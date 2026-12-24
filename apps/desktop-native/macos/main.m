/* p0code Native — experimental macOS WKWebView shell (sits alongside Electron).
 *
 * Adapted in structure from jasonkneen/n3code's Objective-C shell (MIT;
 * see ../LICENSE-NOTICE.md): scriptc core.host.lib.a + Cocoa + WKWebView,
 * spawning the untouched apps/server (--bootstrap-fd 0) and injecting a
 * window.desktopBridge compatible with packages/contracts DesktopBridge.
 *
 * State isolation: NEVER touches ~/.p0code. Home defaults to
 * ~/Library/Application Support/p0code-native (override: P0_NATIVE_HOME),
 * port is a free-probed loopback port (override: P0_NATIVE_PORT), server is
 * skipped with P0_NATIVE_SKIP_SERVER=1 (attach mode, P0_NATIVE_SERVER_URL).
 *
 * Known platform gap: WKWebView has no Chrome DevTools Protocol, so the
 * agent browser tools that ride CDP in Electron (preview_* act/evaluate/
 * screencast/passkeys) cannot attach here. See ../PARITY.md.
 */
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <Security/Security.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <objc/runtime.h>
#import <sys/stat.h>
#import <sys/socket.h>
#import <netinet/in.h>
#import <arpa/inet.h>
#import <unistd.h>
#import <signal.h>
#import "core_abi.h"

static void on_core_panic(void *ctx, const uint8_t *msg, size_t len, uint64_t addr) {
  (void)ctx; (void)addr;
  fprintf(stderr, "[p0native-core] panic: %.*s\n", (int)len, msg ? (const char *)msg : "?");
}

static NSString *copyCoreString(const uint8_t *ptr, size_t len) {
  if (!ptr || len == 0) return @"";
  core_collect();
  return [[NSString alloc] initWithBytes:ptr length:len encoding:NSUTF8StringEncoding] ?: @"";
}

static uint16_t pickFreePort(void) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return 0;
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = 0;
  if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) { close(fd); return 0; }
  socklen_t len = sizeof(addr);
  getsockname(fd, (struct sockaddr *)&addr, &len);
  uint16_t port = ntohs(addr.sin_port);
  close(fd);
  return port;
}

static NSString *randomHexToken(NSUInteger bytes) {
  NSMutableData *data = [NSMutableData dataWithLength:bytes];
  (void)SecRandomCopyBytes(kSecRandomDefault, bytes, data.mutableBytes);
  static const char *hex = "0123456789abcdef";
  NSMutableString *out = [NSMutableString stringWithCapacity:bytes * 2];
  const uint8_t *p = data.bytes;
  for (NSUInteger i = 0; i < bytes; i++) {
    [out appendFormat:@"%c%c", hex[p[i] >> 4], hex[p[i] & 0xf]];
  }
  return out;
}

static NSString *envOr(NSString *name, NSString *fallback) {
  NSString *v = [[[NSProcessInfo processInfo] environment] objectForKey:name];
  return (v && v.length > 0) ? v : fallback;
}

static const unsigned long long kReadMediaMaxBytes = 256ull * 1024 * 1024;

static NSInteger originPort(NSString *scheme, NSInteger port) {
  if (port > 0) return port;
  return [scheme isEqualToString:@"https"] ? 443 : 80;
}

static BOOL isWebUrl(NSURL *url) {
  NSString *scheme = url.scheme.lowercaseString;
  return [scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"];
}

static BOOL strEq(NSString *a, NSString *b) { return a && b && [a isEqualToString:b]; }
static NSString *strOr(NSDictionary *d, NSString *k, NSString *fb) {
  id v = d[k];
  return [v isKindOfClass:[NSString class]] && ((NSString *)v).length > 0 ? (NSString *)v : fb;
}

@interface P0PreviewTab : NSObject
@property (copy) NSString *tabId;
@property (strong) WKWebView *webView;
@property (copy) NSString *url;
@property (copy) NSString *title;
@property (assign) CGFloat zoomFactor;
@property (assign) BOOL shown;
@property (copy) NSString *colorScheme;
@end
@implementation P0PreviewTab
@end

@interface P0AppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate>
@property (strong) NSWindow *window;
@property (strong) WKWebView *webView;
@property (strong) NSTask *serverTask;
@property (assign) uint16_t serverPort;
@property (copy) NSString *bootstrapToken;
@property (copy) NSString *bearerAccessToken;
@property (copy) NSString *nativeHome;      // dir holding native-* files + userdata/
@property (strong) NSMutableDictionary<NSString *, P0PreviewTab *> *previewTabs;
@property (copy) NSString *exposureMode;    // local-only | network-accessible
@property (assign) BOOL tailscaleServeEnabled;
@property (assign) NSInteger tailscaleServePort;
@property (assign) BOOL localEnvEnabled;
@property (copy) NSString *updateChannel;
@property (copy) NSString *pendingPopoutName;
@property (strong) NSMutableArray<NSWindow *> *popoutWindows;
@property (copy) NSString *pendingPickTabId;
@property (copy) NSString *lastOpenedUrl;
@property (assign) BOOL didLogLaunchLinks;
@property (copy) NSString *contextMenuResultId;
@property (assign) NSInteger pendingPickReplyId;
@property (assign) id<NSObject> bootActivity;
@end

@implementation P0AppDelegate

- (NSString *)contextMenuResultId { return objc_getAssociatedObject(self, @selector(contextMenuResultId)); }
- (void)setContextMenuResultId:(NSString *)v { objc_setAssociatedObject(self, @selector(contextMenuResultId), v, OBJC_ASSOCIATION_COPY_NONATOMIC); }
- (NSInteger)pendingPickReplyId { id v = objc_getAssociatedObject(self, @selector(pendingPickReplyId)); return v ? [v integerValue] : -1; }
- (void)setPendingPickReplyId:(NSInteger)v { objc_setAssociatedObject(self, @selector(pendingPickReplyId), @(v), OBJC_ASSOCIATION_RETAIN_NONATOMIC); }

#pragma mark - paths

- (NSString *)nativeDataDir {
  NSString *dir = [self.nativeHome stringByAppendingPathComponent:@"native"];
  [[NSFileManager defaultManager] createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
  return dir;
}

- (NSDictionary *)loadNativeState {
  NSString *path = [[self nativeDataDir] stringByAppendingPathComponent:@"native-shell.json"];
  NSData *data = [NSData dataWithContentsOfFile:path];
  if (data.length == 0) return @{};
  id json = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  return [json isKindOfClass:[NSDictionary class]] ? json : @{};
}

- (void)saveNativeState {
  NSDictionary *state = @{
    @"exposureMode": self.exposureMode ?: @"local-only",
    @"tailscaleServeEnabled": @(self.tailscaleServeEnabled),
    @"tailscaleServePort": @(self.tailscaleServePort),
    @"localEnvironmentEnabled": @(self.localEnvEnabled),
    @"updateChannel": self.updateChannel ?: @"latest",
    @"zoomFactor": @(self.webView ? self.webView.pageZoom : 1.0),
  };
  NSData *data = [NSJSONSerialization dataWithJSONObject:state options:NSJSONWritingPrettyPrinted error:nil];
  NSString *path = [[self nativeDataDir] stringByAppendingPathComponent:@"native-shell.json"];
  [data writeToFile:path atomically:YES];
}

- (id)readJsonFile:(NSString *)name {
  NSString *path = [[self nativeDataDir] stringByAppendingPathComponent:name];
  NSData *data = [NSData dataWithContentsOfFile:path];
  if (data.length == 0) return nil;
  return [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
}

- (void)writeJsonFile:(NSString *)name value:(id)value {
  NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
  NSString *path = [[self nativeDataDir] stringByAppendingPathComponent:name];
  // Set before the write: an atomic write keeps the mode of the file it replaces.
  NSDictionary *ownerOnly = @{NSFilePosixPermissions: @0600};
  NSFileManager *files = [NSFileManager defaultManager];
  if (![files fileExistsAtPath:path]) [files createFileAtPath:path contents:nil attributes:ownerOnly];
  else [files setAttributes:ownerOnly ofItemAtPath:path error:nil];
  [data writeToFile:path atomically:YES];
}

- (NSDictionary *)runtimeHints {
  NSBundle *bundle = [NSBundle mainBundle];
  NSString *res = [bundle resourcePath];
  NSString *path = [res stringByAppendingPathComponent:@"runtime-paths.json"];
  NSData *data = [NSData dataWithContentsOfFile:path];
  if (data.length == 0) return @{};
  id json = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  return [json isKindOfClass:[NSDictionary class]] ? json : @{};
}

- (NSString *)resolveNodePath {
  NSString *execDir = [[NSBundle mainBundle].executablePath stringByDeletingLastPathComponent];
  NSArray<NSString *> *candidates = @[
    envOr(@"P0_NATIVE_NODE", @""),
    [[NSBundle mainBundle].bundlePath stringByAppendingPathComponent:@"Contents/Resources/node"],
    [execDir stringByAppendingPathComponent:@"node"],
    self.runtimeHints[@"nodePath"] ?: @"",
    @"/opt/homebrew/bin/node",
    @"/usr/local/bin/node",
    [NSHomeDirectory() stringByAppendingPathComponent:@".local/share/vite-plus/bin/node"],
    @"/usr/bin/node",
  ];
  for (NSString *c in candidates) {
    if (c.length > 0 && [[NSFileManager defaultManager] isExecutableFileAtPath:c]) return c;
  }
  return @"node";
}

- (NSString *)resolveServerEntry {
  NSBundle *bundle = [NSBundle mainBundle];
  NSString *execDir = [[bundle executablePath] stringByDeletingLastPathComponent];
  NSMutableArray<NSString *> *candidates = [NSMutableArray array];
  [candidates addObject:envOr(@"P0_NATIVE_SERVER_ENTRY", @"")];
  // Repo hint before bundled copy: the bundled dist alone lacks node_modules
  // for native deps, so from a checkout the repo entry (with its node_modules
  // resolution) is the working one. On a user's machine the hint path won't
  // exist and resolution falls through to the bundled copy.
  NSString *hint = self.runtimeHints[@"serverEntry"];
  if (hint.length > 0) [candidates addObject:hint];
  [candidates addObject:[bundle.bundlePath stringByAppendingPathComponent:@"Contents/Resources/server/bin.mjs"]];
  NSString *repoRoot = envOr(@"P0_NATIVE_REPO_ROOT", self.runtimeHints[@"repoRoot"] ?: @"");
  if (repoRoot.length > 0) {
    [candidates addObject:[repoRoot stringByAppendingPathComponent:@"apps/server/dist/bin.mjs"]];
  }
  // Dev layouts: <repo>/apps/desktop-native/dist/.../MacOS/<bin>
  [candidates addObject:[[execDir stringByAppendingPathComponent:@"../../../../../server/dist/bin.mjs"] stringByStandardizingPath]];
  [candidates addObject:[[execDir stringByAppendingPathComponent:@"../../../../server/dist/bin.mjs"] stringByStandardizingPath]];
  [candidates addObject:[[execDir stringByAppendingPathComponent:@"../../../server/dist/bin.mjs"] stringByStandardizingPath]];
  for (NSString *c in candidates) {
    if (c.length > 0 && [[NSFileManager defaultManager] fileExistsAtPath:c]) return c;
  }
  return @"";
}

#pragma mark - logging / events

- (void)logLine:(NSString *)msg {
  NSString *line = [NSString stringWithFormat:@"[p0native] %@", msg];
  fprintf(stderr, "%s\n", line.UTF8String);
  fflush(stderr);
}

- (void)fireEvent:(NSString *)name data:(id)data {
  NSDictionary *evt = data ? @{@"type": name, @"data": data} : @{@"type": name};
  NSData *jsonData = [NSJSONSerialization dataWithJSONObject:evt options:0 error:nil];
  NSString *json = [[NSString alloc] initWithData:jsonData encoding:NSUTF8StringEncoding];
  NSString *js = [NSString stringWithFormat:@"window.__p0NativeEvent && window.__p0NativeEvent(%@);", json];
  [self.webView evaluateJavaScript:js completionHandler:nil];
}

- (void)replyToId:(NSInteger)id result:(id)result {
  NSDictionary *msg = result ? @{@"id": @(id), @"ok": @YES, @"result": result}
                             : @{@"id": @(id), @"ok": @YES, @"result": [NSNull null]};
  NSData *data = [NSJSONSerialization dataWithJSONObject:msg options:0 error:nil];
  NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"{\"id\":0,\"ok\":true}";
  NSString *js = [NSString stringWithFormat:@"window.__p0NativeReply && window.__p0NativeReply(%@);", json];
  [self.webView evaluateJavaScript:js completionHandler:nil];
}

- (void)replyToId:(NSInteger)id error:(NSString *)error {
  NSDictionary *msg = @{@"id": @(id), @"ok": @NO, @"error": error ?: @"native error"};
  NSData *data = [NSJSONSerialization dataWithJSONObject:msg options:0 error:nil];
  NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"{\"id\":0,\"ok\":false,\"error\":\"native error\"}";
  NSString *js = [NSString stringWithFormat:@"window.__p0NativeReply && window.__p0NativeReply(%@);", json];
  [self.webView evaluateJavaScript:js completionHandler:nil];
}

#pragma mark - scriptc core

- (void)coreDispatch:(NSString *)actionJson {
  NSData *data = [actionJson dataUsingEncoding:NSUTF8StringEncoding];
  const uint8_t *outPtr = NULL;
  size_t outLen = 0;
  core_dispatch_json((const uint8_t *)data.bytes, data.length, &outPtr, &outLen);
  [copyCoreString(outPtr, outLen) length];
  core_reset_results();
}

- (NSString *)coreBootstrapJsonForHost:(NSString *)host {
  NSString *readiness = randomHexToken(32);
  const uint8_t *outPtr = NULL;
  size_t outLen = 0;
  NSData *hostData = [host dataUsingEncoding:NSUTF8StringEncoding];
  NSData *homeData = [self.nativeHome dataUsingEncoding:NSUTF8StringEncoding];
  NSData *tokData = [self.bootstrapToken dataUsingEncoding:NSUTF8StringEncoding];
  NSData *secData = [readiness dataUsingEncoding:NSUTF8StringEncoding];
  core_build_backend_bootstrap_json(
      (double)self.serverPort,
      (const uint8_t *)hostData.bytes, hostData.length,
      (const uint8_t *)homeData.bytes, homeData.length,
      (const uint8_t *)tokData.bytes, tokData.length,
      (const uint8_t *)secData.bytes, secData.length,
      self.tailscaleServeEnabled,
      (double)self.tailscaleServePort,
      &outPtr, &outLen);
  NSString *json = copyCoreString(outPtr, outLen);
  core_reset_results();
  return json;
}

- (NSString *)coreNormalizeUrl:(NSString *)raw {
  NSData *data = [raw dataUsingEncoding:NSUTF8StringEncoding];
  const uint8_t *outPtr = NULL;
  size_t outLen = 0;
  core_normalize_preview_url((const uint8_t *)data.bytes, data.length, &outPtr, &outLen);
  NSString *url = copyCoreString(outPtr, outLen);
  core_reset_results();
  return url.length > 0 ? url : raw;
}

#pragma mark - server lifecycle

- (BOOL)waitForServerReady:(uint16_t)port timeout:(NSTimeInterval)timeout {
  NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%u/.well-known/t3/environment", port]];
  NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
  while ([[NSDate date] compare:deadline] == NSOrderedAscending) {
    if (self.serverTask && !self.serverTask.isRunning) {
      [self logLine:[NSString stringWithFormat:@"server exited prematurely (code %d)", self.serverTask.terminationStatus]];
      return NO;
    }
    NSURLRequest *req = [NSURLRequest requestWithURL:url cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:2];
    NSURLResponse *resp = nil;
    NSError *err = nil;
    NSData *data = [NSURLConnection sendSynchronousRequest:req returningResponse:&resp error:&err];
    if (data.length > 0 && [(NSHTTPURLResponse *)resp statusCode] == 200) return YES;
    [NSThread sleepForTimeInterval:0.25];
  }
  return NO;
}

- (NSString *)ensureBearerAccessToken {
  if (self.bearerAccessToken.length > 0) return self.bearerAccessToken;
  if (self.serverPort == 0 || self.bootstrapToken.length == 0) return @"";
  NSURL *tokenUrl = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%u/oauth/token", self.serverPort]];
  NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:tokenUrl];
  req.HTTPMethod = @"POST";
  [req setValue:@"application/x-www-form-urlencoded" forHTTPHeaderField:@"Content-Type"];
  NSString *body = [NSString stringWithFormat:
      @"grant_type=urn%%3Aietf%%3Aparams%%3Aoauth%%3Agrant-type%%3Atoken-exchange"
       "&subject_token=%@"
       "&subject_token_type=urn%%3At3%%3Aparams%%3Aoauth%%3Atoken-type%%3Aenvironment-bootstrap"
       "&requested_token_type=urn%%3Aietf%%3Aparams%%3Aoauth%%3Atoken-type%%3Aaccess_token"
       "&client_label=p0code+Native+Desktop"
       "&client_device_type=desktop",
      self.bootstrapToken];
  req.HTTPBody = [body dataUsingEncoding:NSUTF8StringEncoding];
  req.timeoutInterval = 10.0;
  NSURLResponse *resp = nil;
  NSError *err = nil;
  NSData *data = [NSURLConnection sendSynchronousRequest:req returningResponse:&resp error:&err];
  if (data.length > 0 && [(NSHTTPURLResponse *)resp statusCode] == 200) {
    id json = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if ([json isKindOfClass:[NSDictionary class]]) {
      NSString *tok = json[@"access_token"];
      if ([tok isKindOfClass:[NSString class]] && tok.length > 0) {
        self.bearerAccessToken = tok;
        [self logLine:@"exchanged desktop bootstrap token for bearer access token"];
        return tok;
      }
    }
  }
  [self logLine:[NSString stringWithFormat:@"bearer token exchange failed: %@", err.localizedDescription ?: @"non-200"]];
  return self.bootstrapToken ?: @"";
}

- (BOOL)startServer {
  NSString *entry = [self resolveServerEntry];
  NSString *node = [self resolveNodePath];
  if (entry.length == 0) {
    [self logLine:@"could not locate apps/server/dist/bin.mjs (build the server first: vp run --filter p0 build)"];
    return NO;
  }
  NSString *host = strEq(self.exposureMode, @"network-accessible") ? @"0.0.0.0" : @"127.0.0.1";
  NSString *bootstrapJson = [self coreBootstrapJsonForHost:host];

  NSTask *task = [[NSTask alloc] init];
  task.executableURL = [NSURL fileURLWithPath:node];
  task.arguments = @[entry, @"--bootstrap-fd", @"0"];
  NSMutableDictionary *env = [[[NSProcessInfo processInfo] environment] mutableCopy];
  env[@"T3CODE_PORT"] = [NSString stringWithFormat:@"%u", self.serverPort];
  env[@"P0CODE_HOME"] = self.nativeHome;
  task.environment = env;
  NSPipe *stdinPipe = [NSPipe pipe];
  task.standardInput = stdinPipe;
  NSPipe *stderrPipe = [NSPipe pipe];
  task.standardError = stderrPipe;
  NSString *logPath = [self.nativeHome stringByAppendingPathComponent:@"desktop-server.log"];
  NSFileHandle *logHandle = [NSFileHandle fileHandleForWritingAtPath:logPath];
  if (!logHandle) {
    [[NSFileManager defaultManager] createFileAtPath:logPath contents:nil attributes:nil];
    logHandle = [NSFileHandle fileHandleForWritingAtPath:logPath];
  }
  task.standardOutput = logHandle ?: [NSFileHandle fileHandleWithStandardOutput];
  NSError *err = nil;
  if (![task launchAndReturnError:&err]) {
    [self logLine:[NSString stringWithFormat:@"failed to launch server (%@ %@): %@", node, entry, err.localizedDescription]];
    return NO;
  }
  self.serverTask = task;
  [self logLine:[NSString stringWithFormat:@"server pid=%d entry=%@ port=%u home=%@", task.processIdentifier, entry, self.serverPort, self.nativeHome]];
  @try {
    [[stdinPipe fileHandleForWriting] writeData:[[bootstrapJson stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding]];
    [[stdinPipe fileHandleForWriting] closeFile];
  } @catch (NSException *ex) {
    [self logLine:[NSString stringWithFormat:@"bootstrap write error: %@", ex.reason]];
    return NO;
  }
  NSString *portAction = [NSString stringWithFormat:@"{\"kind\":\"server.set_port\",\"port\":%u}", self.serverPort];
  [self coreDispatch:portAction];
  return [self waitForServerReady:self.serverPort timeout:60];
}

- (void)stopServer {
  if (self.serverTask && self.serverTask.isRunning) {
    [self.serverTask terminate];
    for (int i = 0; i < 40 && self.serverTask.isRunning; i++) {
      [NSThread sleepForTimeInterval:0.05];
    }
    if (self.serverTask.isRunning) {
      kill(self.serverTask.processIdentifier, SIGKILL);
    }
  }
  self.serverTask = nil;
  self.bearerAccessToken = nil;
}

#pragma mark - menus

- (void)buildMenus {
  NSMenu *mainMenu = [[NSMenu alloc] init];
  NSMenuItem *appItem = [[NSMenuItem alloc] init];
  NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"p0code Native"];
  [appMenu addItemWithTitle:@"About p0code Native" action:@selector(showAbout:) keyEquivalent:@""];
  [appMenu addItem:NSMenuItem.separatorItem];
  [appMenu addItemWithTitle:@"Quit p0code Native" action:@selector(terminate:) keyEquivalent:@"q"];
  appItem.submenu = appMenu;
  [mainMenu addItem:appItem];

  NSMenuItem *fileItem = [[NSMenuItem alloc] init];
  NSMenu *fileMenu = [[NSMenu alloc] initWithTitle:@"File"];
  [fileMenu addItemWithTitle:@"Close Window" action:@selector(performClose:) keyEquivalent:@"w"];
  fileItem.submenu = fileMenu;
  [mainMenu addItem:fileItem];

  NSMenuItem *editItem = [[NSMenuItem alloc] init];
  NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"Edit"];
  [editMenu addItemWithTitle:@"Undo" action:@selector(undo:) keyEquivalent:@"z"];
  [editMenu addItemWithTitle:@"Redo" action:@selector(redo:) keyEquivalent:@"Z"];
  [editMenu addItem:NSMenuItem.separatorItem];
  [editMenu addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
  [editMenu addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
  [editMenu addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
  [editMenu addItemWithTitle:@"Paste as Text" action:@selector(pasteAsTextMenu:) keyEquivalent:@"V"];
  [editMenu addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];
  editItem.submenu = editMenu;
  [mainMenu addItem:editItem];

  NSMenuItem *viewItem = [[NSMenuItem alloc] init];
  NSMenu *viewMenu = [[NSMenu alloc] initWithTitle:@"View"];
  [viewMenu addItemWithTitle:@"Reload" action:@selector(reloadPage:) keyEquivalent:@"r"];
  [viewMenu addItem:NSMenuItem.separatorItem];
  [viewMenu addItemWithTitle:@"Zoom In" action:@selector(zoomIn:) keyEquivalent:@"+"]; /* Cmd+= handled in performKeyEquivalent */
  [viewMenu addItemWithTitle:@"Zoom Out" action:@selector(zoomOut:) keyEquivalent:@"-"];
  [viewMenu addItemWithTitle:@"Actual Size" action:@selector(resetZoom:) keyEquivalent:@"0"];
  [viewMenu addItem:NSMenuItem.separatorItem];
  [viewMenu addItemWithTitle:@"Toggle Full Screen" action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
  viewItem.submenu = viewMenu;
  [mainMenu addItem:viewItem];

  NSMenuItem *winItem = [[NSMenuItem alloc] init];
  NSMenu *winMenu = [[NSMenu alloc] initWithTitle:@"Window"];
  [winMenu addItemWithTitle:@"Minimize" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
  [winMenu addItemWithTitle:@"Zoom" action:@selector(performZoom:) keyEquivalent:@""];
  winItem.submenu = winMenu;
  [mainMenu addItem:winItem];

  [NSApp setMainMenu:mainMenu];
}

- (void)showAbout:(id)sender {
  NSDictionary *info = @{
    NSAboutPanelOptionApplicationName: @"p0code Native",
    NSAboutPanelOptionApplicationVersion: [NSBundle mainBundle].infoDictionary[@"CFBundleShortVersionString"] ?: @"0.0.1-experimental.1",
    NSAboutPanelOptionCredits: @"Experimental WKWebView shell alongside the Electron app. See PARITY.md.",
  };
  [NSApp orderFrontStandardAboutPanelWithOptions:info];
}

- (void)reloadPage:(id)sender { [self.webView reload]; }
- (void)zoomIn:(id)sender { [self setWindowZoom:self.webView.pageZoom * 1.1]; }
- (void)zoomOut:(id)sender { [self setWindowZoom:self.webView.pageZoom / 1.1]; }
- (void)resetZoom:(id)sender { [self setWindowZoom:1.0]; }
- (void)toggleFullScreen:(id)sender { [self.window toggleFullScreen:sender]; }
- (void)pasteAsTextMenu:(id)sender { [self pasteAsText]; }

- (void)setWindowZoom:(CGFloat)zoom {
  CGFloat clamped = fmax(0.5, fmin(3.0, zoom));
  if (@available(macOS 14.0, *)) {
    self.webView.pageZoom = clamped;
  }
  NSString *action = [NSString stringWithFormat:@"{\"kind\":\"window.set_zoom\",\"zoomFactor\":%.3f}", clamped];
  [self coreDispatch:action];
  [self fireEvent:@"window.zoom" data:@{@"zoomFactor": @(clamped)}];
  [self saveNativeState];
}

#pragma mark - bridge JS

- (NSString *)jsStringLiteral:(id)value {
  NSData *data = [NSJSONSerialization dataWithJSONObject:value ?: @"" options:NSJSONWritingFragmentsAllowed error:nil];
  return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"\"\"";
}

// The one page that may hold the bridge and its token: the server's, or the dev URL's.
- (NSURL *)appURL {
  NSString *url = envOr(@"P0_NATIVE_SERVER_URL", envOr(@"P0_NATIVE_DEV_URL", @""));
  if (url.length == 0) url = [NSString stringWithFormat:@"http://127.0.0.1:%u/#/", self.serverPort];
  return [NSURL URLWithString:url];
}

- (BOOL)isAppOriginScheme:(NSString *)scheme host:(NSString *)host port:(NSInteger)port {
  NSURL *app = self.appURL;
  return strEq(scheme.lowercaseString, app.scheme.lowercaseString) &&
         strEq(host.lowercaseString, app.host.lowercaseString) &&
         originPort(scheme, port) == originPort(app.scheme, app.port.integerValue);
}

- (BOOL)isAppURL:(NSURL *)url {
  return [self isAppOriginScheme:url.scheme host:url.host port:url.port.integerValue];
}

- (NSString *)buildBridgeScript {
  NSString *locale = [[[NSLocale currentLocale] localeIdentifier] ?: @"en_US" stringByReplacingOccurrencesOfString:@"_" withString:@"-"];
  NSArray *languages = [NSLocale preferredLanguages] ?: @[@"en"];
  NSString *httpBase = [NSString stringWithFormat:@"http://127.0.0.1:%u", self.serverPort];
  NSString *wsBase = [NSString stringWithFormat:@"ws://127.0.0.1:%u", self.serverPort];
  NSString *bearer = self.bearerAccessToken.length > 0 ? self.bearerAccessToken : (self.bootstrapToken ?: @"");
  NSArray *bootstraps = @[@{
    @"id": @"primary", @"label": @"Local",
    @"httpBaseUrl": httpBase, @"wsBaseUrl": wsBase,
    @"bootstrapToken": bearer,
  }];
  NSString *appVersion = [NSBundle mainBundle].infoDictionary[@"CFBundleShortVersionString"] ?: @"0.0.1-experimental.1";

  NSMutableString *s = [NSMutableString string];
  [s appendFormat:@"(function(){\n  if (location.origin !== new URL(%@).origin) return;\n", [self jsStringLiteral:self.appURL.absoluteString]];
  [s appendFormat:@"window.__P0_NATIVE__ = { platform: 'darwin', locale: %@, languages: %@, appVersion: %@, bootstraps: %@ };\n",
      [self jsStringLiteral:locale], [self jsStringLiteral:languages], [self jsStringLiteral:appVersion], [self jsStringLiteral:bootstraps]];
  [s appendString:
    @"  if (window.desktopBridge) return;\n"
    @"  var seq = 1;\n"
    @"  var pending = new Map();\n"
    @"  var listeners = {};\n"
    @"  function setFor(name){ if(!listeners[name]) listeners[name]=new Set(); return listeners[name]; }\n"
    @"  function on(name, fn){ setFor(name).add(fn); return function(){ setFor(name).delete(fn); }; }\n"
    @"  function b64encode(bytes){ var bin=''; for (var i=0;i<bytes.length;i+=32768){ bin += String.fromCharCode.apply(null, bytes.subarray(i, i+32768)); } return btoa(bin); }\n"
    @"  function b64decode(str){ var bin = atob(str); var out = new Uint8Array(bin.length); for (var i=0;i<bin.length;i++) out[i]=bin.charCodeAt(i); return out; }\n"
    @"  function enc(v){ if (v instanceof Uint8Array) return { $u8: b64encode(v) }; if (Array.isArray(v)) return v.map(enc); if (v && typeof v==='object'){ var o={}; for (var k in v) o[k]=enc(v[k]); return o; } return v; }\n"
    @"  function dec(v){ if (v && typeof v==='object'){ if (typeof v.$u8==='string') return b64decode(v.$u8); if (Array.isArray(v)) return v.map(dec); var o={}; for (var k in v) o[k]=dec(v[k]); return o; } return v; }\n"
    @"  function invoke(op, payload){\n"
    @"    return new Promise(function(resolve, reject){\n"
    @"      var id = seq++;\n"
    @"      pending.set(id, { resolve: resolve, reject: reject });\n"
    @"      try { window.webkit.messageHandlers.p0native.postMessage(JSON.stringify({ id: id, op: op, payload: JSON.stringify(enc(payload === undefined ? null : payload)) })); }\n"
    @"      catch(e){ pending.delete(id); reject(e); }\n"
    @"    });\n"
    @"  }\n"
    @"  window.__p0NativeReply = function(msg){ if(!msg) return; var p = pending.get(msg.id); if(!p) return; pending.delete(msg.id); if (msg.ok) p.resolve(dec(msg.result)); else p.reject(new Error(msg.error || 'native bridge error')); };\n"
    @"  window.__p0NativeEvent = function(evt){\n"
    @"    if (!evt) return;\n"
    @"    if (evt.type === 'window.fullscreen') { window.__p0NativeFullscreen = Boolean(evt.data && evt.data.fullscreen); }\n"
    @"    if (evt.type === 'window.zoom') { window.__p0NativeZoom = evt.data.zoomFactor; syncInset(); }\n"
    @"    var set = listeners[evt.type]; if (set) set.forEach(function(fn){ try { fn(evt.data); } catch(e){} });\n"
    @"  };\n"
    @"  window.__p0NativeZoom = 1;\n"
    @"  window.__p0NativeFullscreen = false;\n"
    @"  function syncInset(){ try { document.documentElement.style.setProperty('--desktop-window-controls-inset', (90 / window.__p0NativeZoom) + 'px'); } catch(e){} }\n"
    @"  window.addEventListener('DOMContentLoaded', syncInset);\n"
    @"  var tabStates = new Map();\n"
    @"  function defaultTabState(tabId){ var cur = tabStates.get(tabId); if (cur) return cur; cur = { tabId: tabId, webContentsId: null, navStatus: { kind: 'Idle' }, canGoBack: false, canGoForward: false, zoomFactor: 1, pictureInPicture: false, colorScheme: 'system', audioMuted: false, audible: false, controller: 'human', capturing: false, viewerSize: null, updatedAt: new Date().toISOString() }; tabStates.set(tabId, cur); return cur; }\n"
    @"  function emitTab(tabId, state){ tabStates.set(tabId, state); var set = listeners['preview.state']; if (set) set.forEach(function(fn){ try { fn(tabId, state); } catch(e){} }); }\n"
    @"  window.addEventListener('error', function(e){ try { window.webkit.messageHandlers.p0native.postMessage(JSON.stringify({ id: 0, op: 'debug.log', payload: 'ERROR ' + (e && e.message ? e.message : String(e)) })); } catch(err){} });\n"
    // preview overlay rect sync: find <webview> hosts, report rects inbound
    @"  var lastRects = new Map();\n"
    @"  function syncPreviewRects(){\n"
    @"    try {\n"
    @"      var hosts = document.querySelectorAll('[data-preview-viewport]');\n"
    @"      hosts.forEach(function(host){\n"
    @"        var tabId = host.getAttribute('data-preview-viewport');\n"
    @"        var el = host.querySelector('webview');\n"
    @"        var r = el ? el.getBoundingClientRect() : host.getBoundingClientRect();\n"
    @"        var key = String(Math.round(r.x))+','+String(Math.round(r.y))+','+String(Math.round(r.width))+','+String(Math.round(r.height));\n"
    @"        if (lastRects.get(tabId) === key) return; lastRects.set(tabId, key);\n"
    @"        invoke('preview.attachNow', { tabId: tabId, rect: { x: r.x, y: r.y, width: r.width, height: r.height }, innerWidth: window.innerWidth, innerHeight: window.innerHeight, url: el && el.getAttribute('src') ? el.getAttribute('src') : null }).catch(function(){});\n"
    @"      });\n"
    @"    } catch(e){}\n"
    @"  }\n"
    @"  setInterval(syncPreviewRects, 800);\n"
    @"  try { new MutationObserver(syncPreviewRects).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src','style','class','hidden'] }); } catch(e){}\n"
    @"  window.desktopBridge = {\n"
    @"    isCustomFrontend: function(){ return false; },\n"
    @"    restoreBundledFrontend: function(){ return invoke('frontend.restore', null); },\n"
    @"    getDatabaseMigrationProgress: function(){ return Promise.resolve(null); },\n"
    @"    getAppBranding: function(){ return { baseName: 'p0code', stageLabel: 'Experimental', displayName: 'p0code Native' }; },\n"
    @"    getPathForFile: function(file){ return (file && file.path) || ''; },\n"
    @"    getClientPlatform: function(){ return 'darwin'; },\n"
    @"    restartAudioService: function(){ return Promise.resolve(false); },\n"
    @"    setNotificationBadge: function(b){ return invoke('window.setBadge', b); },\n"
    @"    onNotificationBadgeClear: function(fn){ return on('window.badgeClear', fn); },\n"
    @"    onTrackpadScrollBegin: function(fn){ return on('window.trackpadBegin', fn); },\n"
    @"    onTrackpadScrollEnd: function(fn){ return on('window.trackpadEnd', fn); },\n"
    @"    revealWindow: function(){ return invoke('window.reveal', null); },\n"
    @"    allowThreadPopout: function(name){ return invoke('window.allowPopout', name); },\n"
    @"    revealThreadPopout: function(name){ return invoke('window.revealPopout', name); },\n"
    @"    getSystemLocale: function(){ return window.__P0_NATIVE__.locale; },\n"
    @"    getPreferredSystemLanguages: function(){ return window.__P0_NATIVE__.languages; },\n"
    @"    getPrimaryPasteEnabled: function(){ return false; },\n"
    @"    getLocalEnvironmentBootstraps: function(){ return window.__P0_NATIVE__.bootstraps; },\n"
    @"    getLocalEnvironmentEnabled: function(){ return window.__p0LocalEnvEnabled !== false; },\n"
    @"    setLocalEnvironmentEnabled: function(enabled){ window.__p0LocalEnvEnabled = enabled; return invoke('localenv.setEnabled', enabled); },\n"
    @"    getHostEnvironmentId: function(){ return invoke('localenv.hostEnvironmentId', null); },\n"
    @"    getLocalEnvironmentBearerToken: function(){ return invoke('localenv.bearerToken', null); },\n"
    @"    getClientSettings: function(){ return invoke('storage.getClientSettings', null); },\n"
    @"    setClientSettings: function(s){ return invoke('storage.setClientSettings', s); },\n"
    @"    getConnectionCatalog: function(){ return invoke('storage.getConnectionCatalog', null); },\n"
    @"    setConnectionCatalog: function(catalog, claim){ return invoke('storage.setConnectionCatalog', { catalog: catalog, sshTunnelClaim: claim || null }); },\n"
    @"    discoverSshHosts: function(){ return invoke('ssh.discoverHosts', null); },\n"
    @"    resolveSshHost: function(alias){ return invoke('ssh.resolveHost', alias); },\n"
    @"    requestSnapShotPermissions: function(a){ return invoke('snapshot.requestPermissions', a); },\n"
    @"    getSnapShotState: function(){ return invoke('snapshot.getState', null); },\n"
    @"    setupSnapShot: function(a){ return invoke('snapshot.setup', a); },\n"
    @"    previewSnapShotConfig: function(r){ return invoke('snapshot.previewConfig', r); },\n"
    @"    applySnapShotConfig: function(id){ return invoke('snapshot.applyConfig', id); },\n"
    @"    checkSnapShotShortcut: function(s){ return invoke('snapshot.checkShortcut', s); },\n"
    @"    setSnapShotShortcutSuppressed: function(s){ return invoke('snapshot.setSuppressed', s); },\n"
    @"    listPendingSnapShots: function(){ return invoke('snapshot.listPending', null); },\n"
    @"    readSnapShot: function(id){ return invoke('snapshot.read', id); },\n"
    @"    setSnapShotAnimationDestination: function(d){ return invoke('snapshot.setAnimationDestination', d); },\n"
    @"    dismissSnapShotAnimation: function(id){ return invoke('snapshot.dismissAnimation', id); },\n"
    @"    acknowledgeSnapShot: function(id){ return invoke('snapshot.acknowledge', id); },\n"
    @"    ensureSshEnvironment: function(target, options){ return invoke('ssh.ensure', { target: target, options: options || null }); },\n"
    @"    releaseSshTunnelClaim: function(c){ return invoke('ssh.releaseTunnelClaim', c); },\n"
    @"    disconnectSshEnvironment: function(t){ return invoke('ssh.disconnect', t); },\n"
    @"    fetchSshEnvironmentDescriptor: function(u){ return invoke('ssh.fetchDescriptor', u); },\n"
    @"    bootstrapSshBearerSession: function(u, c){ return invoke('ssh.bootstrapBearer', { httpBaseUrl: u, credential: c }); },\n"
    @"    fetchSshSessionState: function(u, t){ return invoke('ssh.fetchSessionState', { httpBaseUrl: u, bearerToken: t }); },\n"
    @"    onSshPasswordPrompt: function(fn){ return on('ssh.passwordPrompt', fn); },\n"
    @"    onSshPasswordPromptSettled: function(fn){ return on('ssh.passwordSettled', fn); },\n"
    @"    resolveSshPasswordPrompt: function(id, pw){ return invoke('ssh.resolvePassword', { requestId: id, password: pw }); },\n"
    @"    getServerExposureState: function(){ return invoke('server.getExposureState', null); },\n"
    @"    setServerExposureMode: function(m){ return invoke('server.setExposureMode', m); },\n"
    @"    setTailscaleServeEnabled: function(i){ return invoke('server.setTailscaleServe', i); },\n"
    @"    getAdvertisedEndpoints: function(){ return invoke('server.getAdvertisedEndpoints', null); },\n"
    @"    getWslState: function(){ return invoke('wsl.getState', null); },\n"
    @"    setWslBackendEnabled: function(e){ return invoke('wsl.setEnabled', e); },\n"
    @"    setWslDistro: function(d){ return invoke('wsl.setDistro', d); },\n"
    @"    setWslOnly: function(e){ return invoke('wsl.setOnly', e); },\n"
    @"    pickFolder: function(o){ return invoke('dialog.pickFolder', o || null); },\n"
    @"    toLocalBackendPath: function(b, p){ return invoke('dialog.toLocalBackendPath', { backendId: b, path: p }); },\n"
    @"    pickProjectFavicon: function(i){ return invoke('dialog.pickFavicon', i || null); },\n"
    @"    pickThemeFiles: function(){ return invoke('dialog.pickThemeFiles', null); },\n"
    @"    setTheme: function(t){ return invoke('window.setTheme', t); },\n"
    @"    showContextMenu: function(items, position, source){ return invoke('window.contextMenu', { items: items, position: position || null, source: source || null }); },\n"
    @"    receiveProviderAuthCallback: function(u){ return invoke('auth.receiveCallback', u); },\n"
    @"    cancelProviderAuthCallback: function(u){ return invoke('auth.cancelCallback', u); },\n"
    @"    startFileDrag: function(i){ return invoke('filedrag.start', i); },\n"
    @"    openExternal: function(u){ return invoke('window.openExternal', u); },\n"
    @"    readMedia: function(u){ return invoke('window.readMedia', u); },\n"
    @"    writeClipboardPng: function(p){ return invoke('window.writeClipboardPng', p); },\n"
    @"    openSystemSettings: function(p){ return invoke('window.openSystemSettings', p); },\n"
    @"    checkSystemPermission: function(p){ return invoke('window.checkSystemPermission', p); },\n"
    @"    probeRemoteEditors: function(){ return invoke('editors.probe', null); },\n"
    @"    pasteAsText: function(){ return invoke('window.pasteAsText', null); },\n"
    @"    onMenuAction: function(fn){ return on('menu.action', function(d){ fn(typeof d === 'string' ? d : d.action); }); },\n"
    @"    onSnapShotEvent: function(fn){ return on('snapshot.event', fn); },\n"
    @"    onQuitShortcut: function(fn){ return on('window.quitHint', fn); },\n"
    @"    getWindowFullscreenState: function(){ return Boolean(window.__p0NativeFullscreen); },\n"
    @"    onWindowFullscreenStateChange: function(fn){ return on('window.fullscreen', function(d){ fn(Boolean(d && d.fullscreen)); }); },\n"
    @"    getWindowZoomFactor: function(){ return window.__p0NativeZoom || 1; },\n"
    @"    getUpdateState: function(){ return invoke('updates.getState', null); },\n"
    @"    setUpdateChannel: function(c, mv){ return invoke('updates.setChannel', { channel: c, minimumVersion: mv || null }); },\n"
    @"    checkForUpdate: function(){ return invoke('updates.check', null); },\n"
    @"    downloadUpdate: function(){ return invoke('updates.download', null); },\n"
    @"    installUpdate: function(v){ return invoke('updates.install', v || null); },\n"
    @"    onUpdateState: function(fn){ return on('updates.state', fn); },\n"
    @"    cliCommand: {\n"
    @"      getState: function(){ return invoke('cli.getState', null); },\n"
    @"      install: function(){ return invoke('cli.install', null); },\n"
    @"      uninstall: function(){ return invoke('cli.uninstall', null); },\n"
    @"      addToPath: function(){ return invoke('cli.addToPath', null); }\n"
    @"    },\n"
    @"    t3Import: {\n"
    @"      getState: function(){ return invoke('t3import.getState', null); },\n"
    @"      run: function(i){ return invoke('t3import.run', i); },\n"
    @"      restart: function(){ return invoke('t3import.restart', null); }\n"
    @"    },\n"
    @"    backend: {\n"
    @"      getStatus: function(){ return invoke('backend.getStatus', null); },\n"
    @"      updateConfig: function(i){ return invoke('backend.updateConfig', i); },\n"
    @"      control: function(a){ return invoke('backend.control', a); }\n"
    @"    },\n"
    @"    webLinks: {\n"
    @"      setReady: function(r){ return invoke('weblinks.setReady', r); },\n"
    @"      onOpen: function(fn){ return on('weblinks.open', function(d){ fn(typeof d === 'string' ? d : d.url); }); }\n"
    @"    },\n"
    @"    appActivation: {\n"
    @"      setReady: function(r){ return invoke('activation.setReady', r); },\n"
    @"      complete: function(r){ return invoke('activation.complete', r); },\n"
    @"      onRequest: function(fn){ return on('activation.request', fn); }\n"
    @"    },\n"
    @"    preview: {\n"
    @"      setForwardedShortcuts: function(s){ return invoke('preview.setForwardedShortcuts', s); },\n"
    @"      createTab: function(tabId, defaults){ return invoke('preview.createTab', { tabId: tabId, defaults: defaults || null }); },\n"
    @"      closeTab: function(tabId){ return invoke('preview.closeTab', tabId); },\n"
    @"      registerWebview: function(tabId, id){ return invoke('preview.registerWebview', { tabId: tabId, webContentsId: id }); },\n"
    @"      navigate: function(tabId, url){ return invoke('preview.navigate', { tabId: tabId, url: url }); },\n"
    @"      goBack: function(tabId){ return invoke('preview.goBack', tabId); },\n"
    @"      goForward: function(tabId){ return invoke('preview.goForward', tabId); },\n"
    @"      refresh: function(tabId){ return invoke('preview.refresh', tabId); },\n"
    @"      stopLoading: function(tabId){ return invoke('preview.stopLoading', tabId); },\n"
    @"      zoomIn: function(tabId){ return invoke('preview.zoomIn', tabId); },\n"
    @"      zoomOut: function(tabId){ return invoke('preview.zoomOut', tabId); },\n"
    @"      resetZoom: function(tabId){ return invoke('preview.resetZoom', tabId); },\n"
    @"      setZoomFactor: function(tabId, z){ return invoke('preview.setZoomFactor', { tabId: tabId, zoomFactor: z }); },\n"
    @"      hardReload: function(tabId){ return invoke('preview.hardReload', tabId); },\n"
    @"      setColorScheme: function(tabId, cs){ return invoke('preview.setColorScheme', { tabId: tabId, colorScheme: cs }); },\n"
    @"      setAudioMuted: function(tabId, m){ return invoke('preview.setAudioMuted', { tabId: tabId, audioMuted: m }); },\n"
    @"      findInPage: function(tabId, text, o){ return invoke('preview.findInPage', { tabId: tabId, text: text, forward: !o || o.forward !== false, newSession: !o || o.newSession !== false }); },\n"
    @"      stopFindInPage: function(tabId){ return invoke('preview.stopFindInPage', tabId); },\n"
    @"      setShown: function(tabId, shown){ return invoke('preview.setShown', { tabId: tabId, shown: shown }); },\n"
    @"      setCaptureDrawn: function(tabId, drawn){ return invoke('preview.setCaptureDrawn', { tabId: tabId, drawn: drawn }); },\n"
    @"      openDevTools: function(tabId){ return invoke('preview.openDevTools', tabId); },\n"
    @"      clearCookies: function(env, profile){ return invoke('preview.clearCookies', { environmentId: env, profileId: profile || null }); },\n"
    @"      clearCache: function(env, profile){ return invoke('preview.clearCache', { environmentId: env, profileId: profile || null }); },\n"
    @"      getPreviewConfig: function(env, profile, tunnel){ return invoke('preview.getConfig', { environmentId: env, profileId: profile || null, tunnelLoopback: tunnel || null }); },\n"
    @"      onTunnelAccessRequest: function(fn){ return on('preview.tunnelAccess', fn); },\n"
    @"      resolveTunnelAccess: function(id, url){ return invoke('preview.resolveTunnelAccess', { requestId: id, url: url }); },\n"
    @"      forwardPort: function(env, port){ return invoke('preview.forwardPort', { environmentId: env, remotePort: port }); },\n"
    @"      stopPortForward: function(env, port){ return invoke('preview.stopPortForward', { environmentId: env, remotePort: port }); },\n"
    @"      listPortForwards: function(){ return invoke('preview.listPortForwards', null); },\n"
    @"      sharesLoopback: function(env){ return invoke('preview.sharesLoopback', env); },\n"
    @"      onPortForwards: function(fn){ return on('preview.portForwards', fn); },\n"
    @"      listBrowserImportSources: function(){ return invoke('preview.listImportSources', null); },\n"
    @"      importBrowserCookies: function(i){ return invoke('preview.importCookies', i); },\n"
    @"      setAnnotationTheme: function(t){ return invoke('preview.setAnnotationTheme', t); },\n"
    @"      setAnnotationSendEnabled: function(tabId, e){ return invoke('preview.setAnnotationSendEnabled', { tabId: tabId, enabled: e }); },\n"
    @"      annotationVoice: { onEvent: function(fn){ return on('preview.annotationVoice', function(d){ fn(d.tabId, d.event); }); }, update: function(s){ return invoke('preview.annotationVoiceUpdate', s); } },\n"
    @"      pickElement: function(tabId, voice){ return invoke('preview.pickElement', { tabId: tabId, voice: voice || null }); },\n"
    @"      cancelPickElement: function(tabId){ return invoke('preview.cancelPickElement', tabId); },\n"
    @"      captureScreenshot: function(tabId){ return invoke('preview.captureScreenshot', tabId); },\n"
    @"      revealArtifact: function(p){ return invoke('preview.revealArtifact', p); },\n"
    @"      copyArtifactToClipboard: function(p){ return invoke('preview.copyArtifactToClipboard', p); },\n"
    @"      readArtifact: function(id, max){ return invoke('preview.readArtifact', { artifactId: id, maxBytes: max }); },\n"
    @"      pictureInPicture: { open: function(tabId){ return invoke('preview.pipOpen', tabId); }, close: function(tabId){ return invoke('preview.pipClose', tabId); } },\n"
    @"      recording: {\n"
    @"        onInput: function(fn){ return on('preview.recordingInput', fn); },\n"
    @"        startScreencast: function(tabId){ return invoke('preview.recordingStart', tabId); },\n"
    @"        stopScreencast: function(tabId){ return invoke('preview.recordingStop', tabId); },\n"
    @"        save: function(tabId, mime, data){ return invoke('preview.recordingSave', { tabId: tabId, mimeType: mime, data: data }); }\n"
    @"      },\n"
    @"      onStateChange: function(fn){ return on('preview.state', fn); },\n"
    @"      onPointerEvent: function(fn){ return on('preview.pointer', fn); },\n"
    @"      onOpenLink: function(fn){ return on('preview.openLink', fn); },\n"
    @"      onFindResult: function(fn){ return on('preview.findResult', fn); }\n"
    @"    }\n"
    @"  };\n"
    @"  window.__p0NativeEmitTabState = function(tabId, patch){ var cur = Object.assign({}, defaultTabState(tabId), patch || {}); cur.updatedAt = new Date().toISOString(); emitTab(tabId, cur); };\n"
    @"})();\n"];
  return s;
}

#pragma mark - state builders

- (NSDictionary *)backendStatus {
  BOOL running = self.serverTask.isRunning;
  NSString *url = self.serverPort > 0 ? [NSString stringWithFormat:@"http://127.0.0.1:%u", self.serverPort] : nil;
  return @{
    @"mode": @"embedded",
    @"status": running ? @"running" : @"stopped",
    @"running": @(running),
    @"url": url ?: [NSNull null],
    @"remoteUrl": [NSNull null],
    @"binaryPath": [NSNull null],
    @"resolvedBinaryPath": [self resolveServerEntry].length > 0 ? [self resolveServerEntry] : [NSNull null],
    @"driverKind": @"legacy-node",
    @"version": [NSBundle mainBundle].infoDictionary[@"CFBundleShortVersionString"] ?: @"0.0.1-experimental.1",
    @"pid": running ? @(self.serverTask.processIdentifier) : [NSNull null],
    @"serviceInstalled": @NO,
    @"managedByService": @NO,
    @"error": [NSNull null],
  };
}

- (NSDictionary *)exposureState {
  NSString *endpoint = nil;
  if (strEq(self.exposureMode, @"network-accessible") && self.serverPort > 0) {
    endpoint = [NSString stringWithFormat:@"http://127.0.0.1:%u", self.serverPort];
  }
  return @{
    @"mode": self.exposureMode ?: @"local-only",
    @"endpointUrl": endpoint ?: [NSNull null],
    @"advertisedHost": [NSNull null],
    @"tailscaleServeEnabled": @(self.tailscaleServeEnabled),
    @"tailscaleServePort": @(self.tailscaleServePort),
  };
}

- (NSDictionary *)updateState {
  NSString *ver = [NSBundle mainBundle].infoDictionary[@"CFBundleShortVersionString"] ?: @"0.0.1-experimental.1";
#if defined(__arm64__)
  NSString *arch = @"arm64";
#else
  NSString *arch = @"x64";
#endif
  return @{
    @"enabled": @NO,
    @"status": @"disabled",
    @"channel": self.updateChannel ?: @"latest",
    @"currentVersion": ver,
    @"hostArch": arch,
    @"appArch": arch,
    @"runningUnderArm64Translation": @NO,
    @"availableVersion": [NSNull null],
    @"downloadedVersion": [NSNull null],
    @"releaseNotes": @[],
    @"omittedReleaseCount": @0,
    @"downloadPercent": [NSNull null],
    @"checkedAt": [NSNull null],
    @"message": @"Auto-update is not available in the experimental native shell. Use the Electron app to update.",
    @"errorContext": [NSNull null],
    @"canRetry": @NO,
  };
}

- (NSDictionary *)wslState {
  return @{@"enabled": @NO, @"distro": [NSNull null], @"available": @NO, @"wslOnly": @NO, @"distros": @[], @"preflightError": [NSNull null]};
}

- (NSDictionary *)cliState {
  NSString *binDir = [[self nativeDataDir] stringByAppendingPathComponent:@"bin"];
  NSString *installedPath = [binDir stringByAppendingPathComponent:@"p0code"];
  BOOL installed = [[NSFileManager defaultManager] isExecutableFileAtPath:installedPath];
  return @{
    @"supported": @YES,
    @"installedPath": installed ? installedPath : [NSNull null],
    @"onPath": @NO,
    @"launcherPath": [self resolveServerEntry].length > 0 ? [self resolveServerEntry] : [NSNull null],
  };
}

- (NSDictionary *)snapshotState {
  return @{
    @"mode": @"unavailable",
    @"shortcut": @{@"kind": @"both-shift-keys"},
    @"shortcutRegistered": @NO,
    @"shortcutLabel": @"⇧⇧",
    @"macPermissions": @{@"screenRecording": @NO, @"accessibility": @NO},
    @"message": @"SnapShot is not implemented in the experimental native shell yet.",
  };
}

#pragma mark - helpers

- (NSData *)decodeU8:(id)value {
  if ([value isKindOfClass:[NSDictionary class]]) {
    NSString *b64 = value[@"$u8"];
    if ([b64 isKindOfClass:[NSString class]]) {
      return [[NSData alloc] initWithBase64EncodedString:b64 options:0] ?: [NSData data];
    }
  }
  if ([value isKindOfClass:[NSString class]]) {
    return [(NSString *)value dataUsingEncoding:NSUTF8StringEncoding];
  }
  return [NSData data];
}

- (id)syncHttpJson:(NSString *)method url:(NSString *)urlString jsonBody:(id)jsonBody bearer:(NSString *)bearer status:(NSInteger *)statusOut {
  NSURL *url = [NSURL URLWithString:urlString];
  if (!url) return nil;
  NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
  req.HTTPMethod = method;
  req.timeoutInterval = 15.0;
  if (bearer.length > 0) [req setValue:[NSString stringWithFormat:@"Bearer %@", bearer] forHTTPHeaderField:@"Authorization"];
  if (jsonBody) {
    [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    req.HTTPBody = [NSJSONSerialization dataWithJSONObject:jsonBody options:0 error:nil];
  }
  NSURLResponse *resp = nil;
  NSError *err = nil;
  NSData *data = [NSURLConnection sendSynchronousRequest:req returningResponse:&resp error:&err];
  if (statusOut) *statusOut = [(NSHTTPURLResponse *)resp statusCode];
  if (data.length == 0) return nil;
  return [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
}

- (void)pasteAsText {
  NSPasteboard *pb = [NSPasteboard generalPasteboard];
  NSString *text = [pb stringForType:NSPasteboardTypeString] ?: @"";
  NSData *data = [[NSJSONSerialization dataWithJSONObject:@{@"text": text} options:0 error:nil] copy];
  NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
  NSString *js = [NSString stringWithFormat:
      @"(function(){ var t = %@; var sel = window.getSelection(); if (sel && sel.rangeCount){ var r = sel.getRangeAt(0); r.deleteContents(); r.insertNode(document.createTextNode(t.text)); sel.removeAllRanges(); var nr = document.createRange(); nr.setStartAfter(r.startContainer); } })();",
      json];
  // Simpler robust path: execCommand insertText where supported, else replace selection text.
  js = [NSString stringWithFormat:
      @"try { document.execCommand('insertText', false, %@); } catch(e) {}",
      [self jsStringLiteral:text]];
  [self.webView evaluateJavaScript:js completionHandler:nil];
}

#pragma mark - preview tabs

- (P0PreviewTab *)tabForId:(NSString *)tabId create:(BOOL)create {
  P0PreviewTab *tab = self.previewTabs[tabId];
  if (tab || !create) return tab;
  tab = [[P0PreviewTab alloc] init];
  tab.tabId = tabId;
  tab.zoomFactor = 1;
  tab.colorScheme = @"system";
  WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
  cfg.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
  WKUserContentController *ucc = cfg.userContentController;
  [ucc addScriptMessageHandler:self name:@"p0guest"];
  tab.webView = [[WKWebView alloc] initWithFrame:NSZeroRect configuration:cfg];
  tab.webView.navigationDelegate = self;
  tab.webView.UIDelegate = self;
  tab.webView.hidden = YES;
  if (@available(macOS 13.3, *)) { tab.webView.inspectable = YES; }
  self.previewTabs[tabId] = tab;
  [self.window.contentView addSubview:tab.webView];
  [self logLine:[NSString stringWithFormat:@"preview tab created %@", tabId]];
  return tab;
}

- (void)emitPreviewState:(P0PreviewTab *)tab {
  NSString *url = tab.webView.URL.absoluteString ?: tab.url ?: @"about:blank";
  NSString *title = tab.webView.title.length > 0 ? tab.webView.title : (tab.title.length > 0 ? tab.title : url);
  NSString *kind = tab.webView.isLoading ? @"Loading" : ([url isEqualToString:@"about:blank"] ? @"Idle" : @"Success");
  NSDictionary *nav;
  if ([kind isEqualToString:@"Idle"]) {
    nav = @{@"kind": @"Idle"};
  } else {
    nav = @{@"kind": kind, @"url": url, @"title": title};
  }
  NSDictionary *state = @{
    @"tabId": tab.tabId,
    @"webContentsId": [NSNull null],
    @"navStatus": nav,
    @"canGoBack": @(tab.webView.canGoBack),
    @"canGoForward": @(tab.webView.canGoForward),
    @"zoomFactor": @(tab.zoomFactor),
    @"pictureInPicture": @NO,
    @"colorScheme": tab.colorScheme ?: @"system",
    @"audioMuted": @NO,
    @"audible": @NO,
    @"controller": @"human",
    @"capturing": @NO,
    @"viewerSize": [NSNull null],
    @"updatedAt": [[NSISO8601DateFormatter new] stringFromDate:[NSDate date]],
  };
  NSString *action = [NSString stringWithFormat:@"{\"kind\":\"preview.upsert\",\"tabId\":%@,\"url\":%@,\"title\":%@,\"visible\":%@}",
      [self jsStringLiteral:tab.tabId], [self jsStringLiteral:url], [self jsStringLiteral:title], tab.shown ? @"true" : @"false"];
  [self coreDispatch:action];
  // Route through the shim's __p0NativeEmitTabState so listeners get (tabId, state).
  NSString *js = [NSString stringWithFormat:@"window.__p0NativeEmitTabState && window.__p0NativeEmitTabState(%@, %@);",
      [self jsStringLiteral:tab.tabId], [self jsStringLiteral:state]];
  [self.webView evaluateJavaScript:js completionHandler:nil];
}

- (void)applyPreviewZoom:(P0PreviewTab *)tab {
  if (@available(macOS 14.0, *)) {
    tab.webView.pageZoom = tab.zoomFactor;
  }
  NSString *action = [NSString stringWithFormat:@"{\"kind\":\"preview.set_zoom\",\"tabId\":%@,\"zoomFactor\":%.3f}",
      [self jsStringLiteral:tab.tabId], tab.zoomFactor];
  [self coreDispatch:action];
}

#pragma mark - bridge dispatch

- (void)handleOp:(NSString *)op payload:(id)payload replyId:(NSInteger)replyId {
  NSDictionary *p = [payload isKindOfClass:[NSDictionary class]] ? payload : @{};
  BOOL isNativeId = NO;
  (void)isNativeId;

  if (strEq(op, @"debug.log")) {
    [self logLine:[NSString stringWithFormat:@"[web] %@", payload ?: @""]];
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"frontend.restore")) { [self replyToId:replyId result:@YES]; }
  else if (strEq(op, @"window.reveal")) {
    [NSApp activateIgnoringOtherApps:YES];
  [self.window makeKeyAndOrderFront:nil];
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"window.allowPopout")) {
    self.pendingPopoutName = [payload isKindOfClass:[NSString class]] ? payload : @"";
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"window.revealPopout")) {
    for (NSWindow *w in self.popoutWindows) [w makeKeyAndOrderFront:nil];
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"window.setBadge")) {
    NSInteger count = [p[@"count"] integerValue];
    NSApp.dockTile.badgeLabel = count > 0 ? [NSString stringWithFormat:@"%ld", (long)count] : @"";
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"window.setTheme")) {
    NSString *theme = [payload isKindOfClass:[NSString class]] ? payload : @"system";
    if (strEq(theme, @"dark")) NSApp.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    else if (strEq(theme, @"light")) NSApp.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
    else NSApp.appearance = nil;
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"window.pasteAsText")) { [self pasteAsText]; [self replyToId:replyId result:@YES]; }
  else if (strEq(op, @"window.openExternal")) {
    NSString *urlStr = [payload isKindOfClass:[NSString class]] ? payload : @"";
    NSURL *url = [NSURL URLWithString:urlStr];
    BOOL ok = isWebUrl(url) && [[NSWorkspace sharedWorkspace] openURL:url];
    [self replyToId:replyId result:@(ok)];
  }
  else if (strEq(op, @"window.openSystemSettings")) {
    NSString *pane = [payload isKindOfClass:[NSString class]] ? payload : @"full-disk-access";
    NSString *urlStr = @"x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";
    if (strEq(pane, @"full-disk-access")) urlStr = @"x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";
    [[NSWorkspace sharedWorkspace] openURL:[NSURL URLWithString:urlStr]];
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"window.checkSystemPermission")) {
    // No public TCC preflight for Full Disk Access; report false (user can grant in Settings).
    [self replyToId:replyId result:@NO];
  }
  else if (strEq(op, @"window.writeClipboardPng")) {
    NSData *png = [self decodeU8:payload];
    NSPasteboard *pb = [NSPasteboard generalPasteboard];
    [pb clearContents];
    [pb setData:png forType:NSPasteboardTypePNG];
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"window.readMedia")) {
    NSString *urlStr = [payload isKindOfClass:[NSString class]] ? payload : @"";
    NSURL *url = [NSURL URLWithString:urlStr];
    if (!isWebUrl(url)) { [self replyToId:replyId result:[NSNull null]]; return; }
    // To a file first: the whole body crosses the bridge, so its size is checked before it is read.
    [[[NSURLSession sharedSession] downloadTaskWithURL:url completionHandler:^(NSURL *file, NSURLResponse *resp, NSError *err) {
      id result = [NSNull null];
      if (file && !err) {
        NSInteger status = [(NSHTTPURLResponse *)resp statusCode];
        NSNumber *size = nil;
        [file getResourceValue:&size forKey:NSURLFileSizeKey error:nil];
        if (size.unsignedLongLongValue > kReadMediaMaxBytes) status = 413;
        BOOL ok = status >= 200 && status < 300;
        NSData *data = (ok ? [NSData dataWithContentsOfURL:file] : nil) ?: [NSData data];
        result = @{
          @"status": @(status),
          @"mimeType": resp.MIMEType ?: @"application/octet-stream",
          @"data": @{@"$u8": [data base64EncodedStringWithOptions:0]},
        };
      }
      dispatch_async(dispatch_get_main_queue(), ^{ [self replyToId:replyId result:result]; });
    }] resume];
  }
  else if (strEq(op, @"window.contextMenu")) {
    NSArray *items = p[@"items"] ?: @[];
    NSMenu *menu = [[NSMenu alloc] init];
    [self buildContextMenu:menu items:items depth:0];
    NSEvent *event = [NSApp currentEvent];
    NSInteger chosen = -1;
    (void)chosen;
    // NSMenu tracking returns the selected item; capture via representedObject id.
    __block NSString *selectedId = nil;
    for (NSMenuItem *item in menu.itemArray) {
      item.target = self;
      item.action = @selector(contextMenuChosen:);
      item.representedObject = item.representedObject; // id stored at build time
    }
    // Rebuild with action wiring: simpler — pop up and read selection from action callback storage.
    self.contextMenuResultId = nil;
    [NSMenu popUpContextMenu:menu withEvent:event forView:self.webView];
    [self replyToId:replyId result:self.contextMenuResultId ?: [NSNull null]];
  }
  else if (strEq(op, @"editors.probe")) {
    NSMutableArray *found = [NSMutableArray array];
    NSArray *probes = @[
      @{@"id": @"vscode", @"path": @"/Applications/Visual Studio Code.app"},
      @{@"id": @"cursor", @"path": @"/Applications/Cursor.app"},
      @{@"id": @"zed", @"path": @"/Applications/Zed.app"},
    ];
    for (NSDictionary *probe in probes) {
      if ([[NSFileManager defaultManager] fileExistsAtPath:probe[@"path"]]) [found addObject:probe[@"id"]];
    }
    [self replyToId:replyId result:found];
  }
  else if (strEq(op, @"auth.receiveCallback")) {
    NSString *urlStr = [payload isKindOfClass:[NSString class]] ? payload : @"";
    [self logLine:@"provider auth callback received"];
    [self replyToId:replyId result:urlStr];
  }
  else if (strEq(op, @"auth.cancelCallback")) { [self replyToId:replyId result:@YES]; }
  else if (strEq(op, @"filedrag.start")) { [self replyToId:replyId result:@NO]; }
  else if (strEq(op, @"dialog.pickFolder")) {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.allowsMultipleSelection = NO;
    NSString *initial = p[@"initialPath"];
    if (initial.length > 0) panel.directoryURL = [NSURL fileURLWithPath:initial];
    BOOL ok = [panel runModal] == NSModalResponseOK;
    [self replyToId:replyId result:ok ? (panel.URL.path ?: [NSNull null]) : [NSNull null]];
  }
  else if (strEq(op, @"dialog.toLocalBackendPath")) {
    NSString *path = p[@"path"] ?: @"";
    [self replyToId:replyId result:path.length > 0 ? path : [NSNull null]];
  }
  else if (strEq(op, @"dialog.pickFavicon")) {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = YES;
    panel.canChooseDirectories = NO;
    panel.allowedContentTypes = @[UTTypeImage];
    panel.allowsMultipleSelection = NO;
    BOOL ok = [panel runModal] == NSModalResponseOK;
    [self replyToId:replyId result:ok ? (panel.URL.path ?: [NSNull null]) : [NSNull null]];
  }
  else if (strEq(op, @"dialog.pickThemeFiles")) {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = YES;
    panel.canChooseDirectories = NO;
    panel.allowsMultipleSelection = YES;
    BOOL ok = [panel runModal] == NSModalResponseOK;
    if (!ok) { [self replyToId:replyId result:[NSNull null]]; return; }
    NSMutableArray *files = [NSMutableArray array];
    for (NSURL *u in panel.URLs) {
      NSData *data = [NSData dataWithContentsOfURL:u];
      NSString *text = data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"" : @"";
      [files addObject:@{
        @"name": u.lastPathComponent ?: @"",
        @"size": @(data.length),
        @"text": data.length > 1024 * 1024 ? @"" : text,
      }];
    }
    [self replyToId:replyId result:files];
  }
  else if (strEq(op, @"localenv.setEnabled")) {
    self.localEnvEnabled = [payload boolValue];
    [self coreDispatch:[NSString stringWithFormat:@"{\"kind\":\"local_env.set_enabled\",\"enabled\":%@}", self.localEnvEnabled ? @"true" : @"false"]];
    [self saveNativeState];
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"localenv.hostEnvironmentId")) { [self replyToId:replyId result:[NSNull null]]; }
  else if (strEq(op, @"localenv.bearerToken")) {
    __block NSString *token = nil;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      token = [self ensureBearerAccessToken];
      dispatch_async(dispatch_get_main_queue(), ^{
        if (token.length > 0) [self replyToId:replyId result:token];
        else [self replyToId:replyId error:@"could not exchange desktop bootstrap token"];
      });
    });
  }
  else if (strEq(op, @"storage.getClientSettings")) {
    id v = [self readJsonFile:@"client-settings.json"];
    [self replyToId:replyId result:v ?: [NSNull null]];
  }
  else if (strEq(op, @"storage.setClientSettings")) {
    if ([payload isKindOfClass:[NSDictionary class]]) [self writeJsonFile:@"client-settings.json" value:payload];
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"storage.getConnectionCatalog")) {
    // NOTE: plaintext in this experiment (Electron encrypts via safeStorage).
    // Keychain-backed catalog is the documented follow-up in PARITY.md.
    id v = [self readJsonFile:@"connection-catalog.json"];
    NSString *catalog = [v isKindOfClass:[NSDictionary class]] ? v[@"catalog"] : nil;
    [self replyToId:replyId result:@{@"catalog": catalog ?: [NSNull null], @"catalogError": [NSNull null]}];
  }
  else if (strEq(op, @"storage.setConnectionCatalog")) {
    NSString *catalog = p[@"catalog"] ?: @"";
    [self writeJsonFile:@"connection-catalog.json" value:@{@"catalog": catalog}];
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"backend.getStatus")) { [self replyToId:replyId result:[self backendStatus]]; }
  else if (strEq(op, @"backend.updateConfig")) { [self replyToId:replyId result:[self backendStatus]]; }
  else if (strEq(op, @"backend.control")) {
    NSString *action = [payload isKindOfClass:[NSString class]] ? payload : @"";
    if (strEq(action, @"stop")) [self stopServer];
    else if (strEq(action, @"start")) { if (!self.serverTask.isRunning) [self startServer]; }
    else if (strEq(action, @"restart")) { [self stopServer]; [self startServer]; }
    [self replyToId:replyId result:[self backendStatus]];
  }
  else if (strEq(op, @"server.getExposureState")) { [self replyToId:replyId result:[self exposureState]]; }
  else if (strEq(op, @"server.setExposureMode")) {
    NSString *mode = [payload isKindOfClass:[NSString class]] ? payload : @"local-only";
    BOOL changed = !strEq(mode, self.exposureMode);
    self.exposureMode = mode;
    [self saveNativeState];
    if (changed && self.serverTask.isRunning) {
      [self stopServer];
      [self startServer];
    }
    [self replyToId:replyId result:[self exposureState]];
  }
  else if (strEq(op, @"server.setTailscaleServe")) {
    self.tailscaleServeEnabled = [p[@"enabled"] boolValue];
    if (p[@"port"]) self.tailscaleServePort = [p[@"port"] integerValue];
    [self saveNativeState];
    if (self.serverTask.isRunning) { [self stopServer]; [self startServer]; }
    [self replyToId:replyId result:[self exposureState]];
  }
  else if (strEq(op, @"server.getAdvertisedEndpoints")) {
    NSMutableArray *eps = [NSMutableArray array];
    if (self.serverPort > 0) {
      [eps addObject:@{
        @"id": @"p0native-local",
        @"label": @"Local",
        @"provider": @{@"id": @"p0native", @"label": @"p0code Native", @"kind": @"core", @"isAddon": @NO},
        @"httpBaseUrl": [NSString stringWithFormat:@"http://127.0.0.1:%u", self.serverPort],
        @"wsBaseUrl": [NSString stringWithFormat:@"ws://127.0.0.1:%u", self.serverPort],
        @"reachability": strEq(self.exposureMode, @"network-accessible") ? @"lan" : @"loopback",
        @"compatibility": @{@"hostedHttpsApp": @"unknown", @"desktopApp": @"compatible"},
        @"source": @"desktop-core",
        @"status": @"available",
        @"isDefault": @YES,
      }];
    }
    [self replyToId:replyId result:eps];
  }
  else if (strEq(op, @"wsl.getState") || strEq(op, @"wsl.setEnabled") || strEq(op, @"wsl.setDistro") || strEq(op, @"wsl.setOnly")) {
    [self replyToId:replyId result:[self wslState]];
  }
  else if (strEq(op, @"updates.getState")) { [self replyToId:replyId result:[self updateState]]; }
  else if (strEq(op, @"updates.setChannel")) {
    NSString *ch = p[@"channel"];
    if (ch.length > 0) { self.updateChannel = ch; [self saveNativeState]; }
    [self replyToId:replyId result:[self updateState]];
  }
  else if (strEq(op, @"updates.check")) { [self replyToId:replyId result:@{@"checked": @NO, @"state": [self updateState]}]; }
  else if (strEq(op, @"updates.download") || strEq(op, @"updates.install")) {
    [self replyToId:replyId result:@{@"accepted": @NO, @"completed": @NO, @"state": [self updateState]}];
  }
  else if (strEq(op, @"cli.getState")) { [self replyToId:replyId result:[self cliState]]; }
  else if (strEq(op, @"cli.install") || strEq(op, @"cli.uninstall") || strEq(op, @"cli.addToPath")) {
    NSString *binDir = [[self nativeDataDir] stringByAppendingPathComponent:@"bin"];
    [[NSFileManager defaultManager] createDirectoryAtPath:binDir withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *shim = [binDir stringByAppendingPathComponent:@"p0code"];
    if (strEq(op, @"cli.uninstall")) {
      [[NSFileManager defaultManager] removeItemAtPath:shim error:nil];
    } else {
      NSString *entry = [self resolveServerEntry];
      NSString *node = [self resolveNodePath];
      NSString *script = [NSString stringWithFormat:@"#!/bin/sh\nexec \"%@\" \"%@\" \"$@\"\n", node, entry];
      [script writeToFile:shim atomically:YES encoding:NSUTF8StringEncoding error:nil];
      chmod(shim.fileSystemRepresentation, 0755);
      if (strEq(op, @"cli.addToPath")) {
        NSString *profile = [NSHomeDirectory() stringByAppendingPathComponent:@".zprofile"];
        NSString *line = [NSString stringWithFormat:@"export PATH=\"%@:$PATH\"\n", binDir];
        NSString *existing = [NSString stringWithContentsOfFile:profile encoding:NSUTF8StringEncoding error:nil] ?: @"";
        if (![existing containsString:binDir]) {
          [[existing stringByAppendingString:line] writeToFile:profile atomically:YES encoding:NSUTF8StringEncoding error:nil];
        }
      }
    }
    [self replyToId:replyId result:[self cliState]];
  }
  else if (strEq(op, @"t3import.getState")) {
    NSString *stock = [NSHomeDirectory() stringByAppendingPathComponent:@".t3"];
    BOOL hasStock = [[NSFileManager defaultManager] fileExistsAtPath:[stock stringByAppendingPathComponent:@"userdata"]];
    [self replyToId:replyId result:@{
      @"supported": @NO, @"stockHome": stock, @"appHome": self.nativeHome,
      @"hasStockData": @(hasStock), @"alreadyMigrated": @NO,
    }];
  }
  else if (strEq(op, @"t3import.run")) { [self replyToId:replyId result:@{@"ok": @NO, @"error": @"T3 import is not supported in the experimental native shell."}]; }
  else if (strEq(op, @"t3import.restart")) { [self replyToId:replyId result:@YES]; }
  else if (strEq(op, @"weblinks.setReady") || strEq(op, @"activation.setReady") || strEq(op, @"activation.complete")) {
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"ssh.discoverHosts")) { [self replyToId:replyId result:[self discoverSshHosts]]; }
  else if (strEq(op, @"ssh.resolveHost")) {
    NSString *alias = [payload isKindOfClass:[NSString class]] ? payload : @"";
    [self replyToId:replyId result:[self resolveSshHost:alias]];
  }
  else if (strEq(op, @"ssh.ensure")) {
    [self replyToId:replyId error:@"SSH environments are not supported in the native shell yet (ssh -W tunnel TODO, see PARITY.md)."];
  }
  else if (strEq(op, @"ssh.releaseTunnelClaim") || strEq(op, @"ssh.disconnect") || strEq(op, @"ssh.resolvePassword")) {
    [self replyToId:replyId result:@YES];
  }
  else if (strEq(op, @"ssh.fetchDescriptor")) {
    NSString *base = [payload isKindOfClass:[NSString class]] ? payload : @"";
    NSString *url = [base stringByAppendingString:@"/.well-known/t3/environment"];
    NSInteger status = 0;
    id json = [self syncHttpJson:@"GET" url:url jsonBody:nil bearer:nil status:&status];
    if (json) [self replyToId:replyId result:json];
    else [self replyToId:replyId error:[NSString stringWithFormat:@"descriptor fetch failed (%ld)", (long)status]];
  }
  else if (strEq(op, @"ssh.bootstrapBearer") || strEq(op, @"ssh.fetchSessionState")) {
    NSString *base = p[@"httpBaseUrl"] ?: @"";
    if (strEq(op, @"ssh.bootstrapBearer")) {
      NSInteger status = 0;
      id json = [self syncHttpJson:@"POST" url:[base stringByAppendingString:@"/api/auth/browser-session"]
                          jsonBody:@{@"credential": p[@"credential"] ?: @""} bearer:nil status:&status];
      if (json) [self replyToId:replyId result:json];
      else [self replyToId:replyId error:[NSString stringWithFormat:@"bootstrap failed (%ld)", (long)status]];
    } else {
      NSInteger status = 0;
      id json = [self syncHttpJson:@"GET" url:[base stringByAppendingString:@"/api/auth/session"]
                          jsonBody:nil bearer:p[@"bearerToken"] status:&status];
      if (json) [self replyToId:replyId result:json];
      else [self replyToId:replyId error:[NSString stringWithFormat:@"session fetch failed (%ld)", (long)status]];
    }
  }
  else if ([op hasPrefix:@"snapshot."]) {
    [self handleSnapshotOp:op payload:payload replyId:replyId];
  }
  else if ([op hasPrefix:@"preview."]) {
    [self handlePreviewOp:op payload:payload replyId:replyId];
  }
  else {
    [self logLine:[NSString stringWithFormat:@"unhandled op %@", op]];
    [self replyToId:replyId error:[NSString stringWithFormat:@"op not implemented in native shell: %@", op]];
  }
}

- (void)buildContextMenu:(NSMenu *)menu items:(NSArray *)items depth:(NSInteger)depth {
  for (id raw in items) {
    if (![raw isKindOfClass:[NSDictionary class]]) continue;
    NSDictionary *item = raw;
    NSString *label = item[@"label"] ?: item[@"id"] ?: @"";
    if (item[@"separatorBefore"]) [menu addItem:NSMenuItem.separatorItem];
    if ([item[@"header"] boolValue]) {
      NSMenuItem *header = [[NSMenuItem alloc] initWithTitle:label action:nil keyEquivalent:@""];
      header.enabled = NO;
      [menu addItem:header];
      continue;
    }
    NSMenuItem *menuItem = [[NSMenuItem alloc] initWithTitle:label action:@selector(contextMenuChosen:) keyEquivalent:@""];
    menuItem.target = self;
    menuItem.enabled = ![item[@"disabled"] boolValue];
    if ([item[@"checked"] boolValue]) menuItem.state = NSControlStateValueOn;
    menuItem.representedObject = item[@"id"];
    NSArray *children = item[@"children"];
    if ([children isKindOfClass:[NSArray class]] && children.count > 0) {
      NSMenu *sub = [[NSMenu alloc] init];
      [self buildContextMenu:sub items:children depth:depth + 1];
      menuItem.submenu = sub;
    }
    [menu addItem:menuItem];
  }
}

- (void)contextMenuChosen:(NSMenuItem *)sender {
  self.contextMenuResultId = [sender.representedObject isKindOfClass:[NSString class]] ? sender.representedObject : nil;
}

#pragma mark - ssh helpers

- (NSArray<NSDictionary *> *)sshConfigBlocks {
  NSString *path = [NSHomeDirectory() stringByAppendingPathComponent:@".ssh/config"];
  NSString *content = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] ?: @"";
  NSMutableArray *blocks = [NSMutableArray array];
  NSMutableDictionary *current = nil;
  for (NSString *line in [content componentsSeparatedByCharactersInSet:[NSCharacterSet newlineCharacterSet]]) {
    NSString *trimmed = [line stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
    if (trimmed.length == 0 || [trimmed hasPrefix:@"#"]) continue;
    NSArray<NSString *> *parts = [trimmed componentsSeparatedByCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
    NSMutableArray<NSString *> *tokens = [NSMutableArray array];
    for (NSString *part in parts) if (part.length > 0) [tokens addObject:part];
    if (tokens.count < 2) continue;
    NSString *key = [tokens[0] lowercaseString];
    NSString *value = tokens[1];
    if ([key isEqualToString:@"host"]) {
      if (current) [blocks addObject:current];
      current = [@{@"alias": value} mutableCopy];
    } else if (current) {
      if ([key isEqualToString:@"hostname"]) current[@"hostname"] = value;
      else if ([key isEqualToString:@"user"]) current[@"username"] = value;
      else if ([key isEqualToString:@"port"]) current[@"port"] = @([value integerValue]);
    }
  }
  if (current) [blocks addObject:current];
  return blocks;
}

- (NSArray *)discoverSshHosts {
  NSMutableArray *out = [NSMutableArray array];
  for (NSDictionary *b in [self sshConfigBlocks]) {
    NSString *alias = b[@"alias"];
    if (!alias || [alias isEqualToString:@"*"] || [alias containsString:@"*"]) continue;
    [out addObject:@{
      @"alias": alias,
      @"hostname": b[@"hostname"] ?: alias,
      @"username": b[@"username"] ?: [NSNull null],
      @"port": b[@"port"] ?: [NSNull null],
      @"source": @"ssh-config",
    }];
  }
  return out;
}

- (NSDictionary *)resolveSshHost:(NSString *)alias {
  for (NSDictionary *b in [self sshConfigBlocks]) {
    if ([b[@"alias"] isEqualToString:alias]) {
      return @{
        @"alias": alias,
        @"hostname": b[@"hostname"] ?: alias,
        @"username": b[@"username"] ?: [NSNull null],
        @"port": b[@"port"] ?: [NSNull null],
      };
    }
  }
  return @{@"alias": alias ?: @"", @"hostname": alias ?: @"", @"username": [NSNull null], @"port": [NSNull null]};
}

#pragma mark - snapshot stubs

- (void)handleSnapshotOp:(NSString *)op payload:(id)payload replyId:(NSInteger)replyId {
  (void)payload;
  if (strEq(op, @"snapshot.getState")) { [self replyToId:replyId result:[self snapshotState]]; }
  else if (strEq(op, @"snapshot.listPending")) { [self replyToId:replyId result:@[]]; }
  else if (strEq(op, @"snapshot.previewConfig")) { [self replyToId:replyId result:[NSNull null]]; }
  else if (strEq(op, @"snapshot.applyConfig")) { [self replyToId:replyId result:@{@"backupPath": [NSNull null], @"warning": @"SnapShot config is not supported in the native shell yet."}]; }
  else if (strEq(op, @"snapshot.checkShortcut")) { [self replyToId:replyId result:@{@"available": @NO, @"message": @"Native shortcut registration is not implemented yet."}]; }
  else if (strEq(op, @"snapshot.read")) { [self replyToId:replyId error:@"SnapShot is not implemented in the native shell yet."]; }
  else { [self replyToId:replyId result:@YES]; }
}

#pragma mark - preview ops

- (void)handlePreviewOp:(NSString *)op payload:(id)payload replyId:(NSInteger)replyId {
  NSDictionary *p = [payload isKindOfClass:[NSDictionary class]] ? payload : @{};
  NSString *tabId = [p[@"tabId"] isKindOfClass:[NSString class]] ? p[@"tabId"] : ([payload isKindOfClass:[NSString class]] ? payload : @"");
  if (tabId.length == 0 && !strEq(op, @"preview.listPortForwards") && !strEq(op, @"preview.listImportSources") && !strEq(op, @"preview.attachNow")) {
    // Some ops carry tabId in payload dict under different keys; tolerate.
    tabId = p[@"tabId"] ?: @"";
  }

  if (strEq(op, @"preview.attachNow")) {
    P0PreviewTab *tab = [self tabForId:tabId create:YES];
    NSDictionary *rect = p[@"rect"];
    CGFloat innerW = [p[@"innerWidth"] doubleValue];
    CGFloat innerH = [p[@"innerHeight"] doubleValue];
    CGFloat boundsW = self.webView.bounds.size.width;
    CGFloat boundsH = self.webView.bounds.size.height;
    CGFloat scaleX = innerW > 0 ? boundsW / innerW : 1.0;
    CGFloat scaleY = innerH > 0 ? boundsH / innerH : 1.0;
    CGFloat x = [rect[@"x"] doubleValue] * scaleX;
    CGFloat yCss = [rect[@"y"] doubleValue] * scaleY;
    CGFloat w = [rect[@"width"] doubleValue] * scaleX;
    CGFloat h = [rect[@"height"] doubleValue] * scaleY;
    CGFloat y = boundsH - yCss - h;
    if (w <= 1 || h <= 1) {
      tab.webView.hidden = YES;
    } else {
      tab.webView.frame = NSMakeRect(x, y, w, h);
      tab.webView.hidden = NO;
      [self.window.contentView addSubview:tab.webView positioned:NSWindowAbove relativeTo:nil];
      NSString *src = p[@"url"];
      if ([src isKindOfClass:[NSString class]] && src.length > 0 && ![src isEqualToString:tab.webView.URL.absoluteString]) {
        NSURL *u = [NSURL URLWithString:[self coreNormalizeUrl:src]];
        if (u && tab.webView.URL == nil) [tab.webView loadRequest:[NSURLRequest requestWithURL:u]];
      }
    }
    [self replyToId:replyId result:@YES];
    return;
  }
  if (strEq(op, @"preview.listPortForwards")) { [self replyToId:replyId result:@[]]; return; }
  if (strEq(op, @"preview.listImportSources")) { [self replyToId:replyId result:@[]]; return; }
  if (strEq(op, @"preview.sharesLoopback")) { [self replyToId:replyId result:@YES]; return; }
  if (strEq(op, @"preview.forwardPort")) {
    NSInteger remotePort = [p[@"remotePort"] integerValue];
    [self replyToId:replyId result:@{
      @"environmentId": p[@"environmentId"] ?: @"primary",
      @"remotePort": @(remotePort),
      @"localPort": @(remotePort),
    }];
    return;
  }
  if (strEq(op, @"preview.stopPortForward") || strEq(op, @"preview.setForwardedShortcuts") ||
      strEq(op, @"preview.registerWebview") || strEq(op, @"preview.setCaptureDrawn") ||
      strEq(op, @"preview.setAnnotationTheme") || strEq(op, @"preview.setAnnotationSendEnabled") ||
      strEq(op, @"preview.annotationVoiceUpdate") || strEq(op, @"preview.cancelPickElement") ||
      strEq(op, @"preview.pipOpen") || strEq(op, @"preview.pipClose") || strEq(op, @"preview.recordingStop")) {
    [self replyToId:replyId result:@YES];
    return;
  }
  if (strEq(op, @"preview.getConfig")) {
    [self replyToId:replyId result:@{@"partition": [NSString stringWithFormat:@"p0native-%@", p[@"environmentId"] ?: @"primary"], @"webPreferences": @"", @"preloadUrl": [NSNull null]}];
    return;
  }
  if (strEq(op, @"preview.clearCookies") || strEq(op, @"preview.clearCache")) {
    WKWebsiteDataStore *store = [WKWebsiteDataStore defaultDataStore];
    NSArray<NSString *> *types = strEq(op, @"preview.clearCookies")
        ? @[WKWebsiteDataTypeCookies, WKWebsiteDataTypeLocalStorage, WKWebsiteDataTypeSessionStorage]
        : @[WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache];
    NSDate *since = [NSDate dateWithTimeIntervalSince1970:0];
    [store removeDataOfTypes:[NSSet setWithArray:types] modifiedSince:since completionHandler:^{
      [self replyToId:replyId result:@YES];
    }];
    return;
  }
  if (strEq(op, @"preview.importCookies")) {
    [self replyToId:replyId result:@{@"importedCookies": @0, @"sourceId": p[@"sourceId"] ?: [NSNull null]}];
    return;
  }
  if (strEq(op, @"preview.resolveTunnelAccess")) { [self replyToId:replyId result:@YES]; return; }
  if (strEq(op, @"preview.recordingStart")) {
    [self replyToId:replyId result:@{@"_tag": @"PreviewCaptureFailure", @"reason": @"capture-unavailable", @"stage": @"recording-start"}];
    return;
  }
  if (strEq(op, @"preview.recordingSave")) {
    NSData *data = [self decodeU8:p[@"data"]];
    NSString *artifactId = randomHexToken(8);
    NSString *dir = [[self nativeDataDir] stringByAppendingPathComponent:@"preview-artifacts"];
    [[NSFileManager defaultManager] createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *path = [[dir stringByAppendingPathComponent:artifactId] stringByAppendingString:@".webm"];
    [data writeToFile:path atomically:YES];
    [self replyToId:replyId result:@{
      @"id": artifactId, @"tabId": tabId, @"path": path,
      @"mimeType": p[@"mimeType"] ?: @"video/webm", @"sizeBytes": @(data.length),
      @"createdAt": [[NSISO8601DateFormatter new] stringFromDate:[NSDate date]],
    }];
    return;
  }
  if (strEq(op, @"preview.revealArtifact")) {
    NSString *path = [payload isKindOfClass:[NSString class]] ? payload : @"";
    if (path.length > 0) [[NSWorkspace sharedWorkspace] selectFile:path inFileViewerRootedAtPath:[path stringByDeletingLastPathComponent]];
    [self replyToId:replyId result:@YES];
    return;
  }
  if (strEq(op, @"preview.copyArtifactToClipboard")) {
    NSString *path = [payload isKindOfClass:[NSString class]] ? payload : @"";
    NSPasteboard *pb = [NSPasteboard generalPasteboard];
    [pb clearContents];
    if (path.length > 0) [pb setString:path forType:NSPasteboardTypeString];
    [self replyToId:replyId result:@YES];
    return;
  }
  if (strEq(op, @"preview.readArtifact")) {
    NSString *artifactId = [p[@"artifactId"] isKindOfClass:[NSString class]] ? p[@"artifactId"] : @"";
    NSInteger maxBytes = [p[@"maxBytes"] integerValue];
    NSString *dir = [[self nativeDataDir] stringByAppendingPathComponent:@"preview-artifacts"];
    NSString *path = nil;
    for (NSString *name in [[NSFileManager defaultManager] contentsOfDirectoryAtPath:dir error:nil]) {
      if ([name hasPrefix:artifactId]) { path = [dir stringByAppendingPathComponent:name]; break; }
    }
    NSData *data = path ? [NSData dataWithContentsOfFile:path] : nil;
    if (!data) { [self replyToId:replyId error:@"artifact not found"]; return; }
    if (maxBytes > 0 && data.length > (NSUInteger)maxBytes) { [self replyToId:replyId error:@"artifact exceeds maxBytes"]; return; }
    [self replyToId:replyId result:@{@"$u8": [data base64EncodedStringWithOptions:0]}];
    return;
  }

  P0PreviewTab *tab = nil;
  if (strEq(op, @"preview.createTab")) {
    tab = [self tabForId:tabId create:YES];
    NSDictionary *defaults = p[@"defaults"];
    if ([defaults[@"zoomFactor"] doubleValue] > 0) tab.zoomFactor = [defaults[@"zoomFactor"] doubleValue];
    if ([defaults[@"colorScheme"] isKindOfClass:[NSString class]]) tab.colorScheme = defaults[@"colorScheme"];
    [self applyPreviewZoom:tab];
    [self replyToId:replyId result:@YES];
    [self emitPreviewState:tab];
    return;
  }
  if (strEq(op, @"preview.closeTab")) {
    tab = self.previewTabs[tabId];
    [tab.webView removeFromSuperview];
    [self.previewTabs removeObjectForKey:tabId];
    [self coreDispatch:[NSString stringWithFormat:@"{\"kind\":\"preview.remove\",\"tabId\":%@}", [self jsStringLiteral:tabId]]];
    [self replyToId:replyId result:@YES];
    return;
  }

  tab = [self tabForId:tabId create:YES];
  if (!tab) { [self replyToId:replyId error:@"preview tab not found"]; return; }

  if (strEq(op, @"preview.navigate")) {
    NSString *normalized = [self coreNormalizeUrl:p[@"url"] ?: @"about:blank"];
    tab.url = normalized;
    [tab.webView loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:normalized]]];
  } else if (strEq(op, @"preview.goBack")) { [tab.webView goBack]; }
  else if (strEq(op, @"preview.goForward")) { [tab.webView goForward]; }
  else if (strEq(op, @"preview.refresh")) { [tab.webView reload]; }
  else if (strEq(op, @"preview.hardReload")) {
    [tab.webView.configuration.websiteDataStore.httpCookieStore getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
      (void)cookies;
    }];
    [tab.webView reload];
  } else if (strEq(op, @"preview.stopLoading")) { [tab.webView stopLoading]; }
  else if (strEq(op, @"preview.zoomIn")) { tab.zoomFactor = fmin(3.0, tab.zoomFactor * 1.2); [self applyPreviewZoom:tab]; }
  else if (strEq(op, @"preview.zoomOut")) { tab.zoomFactor = fmax(0.5, tab.zoomFactor / 1.2); [self applyPreviewZoom:tab]; }
  else if (strEq(op, @"preview.resetZoom")) { tab.zoomFactor = 1; [self applyPreviewZoom:tab]; }
  else if (strEq(op, @"preview.setZoomFactor")) {
    tab.zoomFactor = fmax(0.5, fmin(3.0, [p[@"zoomFactor"] doubleValue]));
    [self applyPreviewZoom:tab];
  } else if (strEq(op, @"preview.setColorScheme")) {
    tab.colorScheme = p[@"colorScheme"] ?: @"system";
    // WKWebView has no per-webview color-scheme emulation; approximate with a CSS color-scheme override.
    NSString *cssScheme = strEq(tab.colorScheme, @"dark") ? @"dark" : (strEq(tab.colorScheme, @"light") ? @"light" : @"");
    [tab.webView evaluateJavaScript:[NSString stringWithFormat:@"document.documentElement.style.colorScheme = %@;", [self jsStringLiteral:cssScheme]] completionHandler:nil];
  } else if (strEq(op, @"preview.setAudioMuted")) {
    BOOL muted = [p[@"audioMuted"] boolValue];
    [tab.webView evaluateJavaScript:[NSString stringWithFormat:@"document.querySelectorAll('audio,video').forEach(function(m){ m.muted = %@; });", muted ? @"true" : @"false"] completionHandler:nil];
  } else if (strEq(op, @"preview.setShown")) {
    tab.shown = [p[@"shown"] boolValue];
    if (!tab.shown) tab.webView.hidden = YES;
    [self emitPreviewState:tab];
  } else if (strEq(op, @"preview.openDevTools")) {
    [self logLine:@"openDevTools: WKWebView has no programmatic DevTools (Safari Web Inspector only, inspectable=YES)"];
  } else if (strEq(op, @"preview.findInPage")) {
    NSString *text = p[@"text"] ?: @"";
    BOOL forward = [p[@"forward"] boolValue];
    NSString *js = [NSString stringWithFormat:
        @"(function(){ var found = window.find(%@, false, %@, true, false, true, false); window.__p0FindCount = found ? 1 : 0; return found; })();",
        [self jsStringLiteral:text], forward ? @"false" : @"true"];
    __weak typeof(self) weakSelf = self;
    [tab.webView evaluateJavaScript:js completionHandler:^(id result, NSError *error) {
      (void)error;
      NSInteger count = [result boolValue] ? 1 : 0;
      [weakSelf fireEvent:@"preview.findResult" data:@{@"tabId": tabId, @"activeMatchOrdinal": count > 0 ? @1 : @0, @"matches": @(count)}];
    }];
  } else if (strEq(op, @"preview.stopFindInPage")) {
    [tab.webView evaluateJavaScript:@"window.getSelection && window.getSelection().removeAllRanges();" completionHandler:nil];
  } else if (strEq(op, @"preview.captureScreenshot")) {
    WKSnapshotConfiguration *cfg = [[WKSnapshotConfiguration alloc] init];
    __weak typeof(self) weakSelf = self;
    [tab.webView takeSnapshotWithConfiguration:cfg completionHandler:^(NSImage *image, NSError *error) {
      if (!image || error) {
        [weakSelf replyToId:replyId result:@{@"_tag": @"PreviewCaptureFailure", @"reason": @"capture-failed", @"stage": @"screenshot"}];
        return;
      }
      NSData *png = [image TIFFRepresentation];
      // TIFF -> PNG via NSBitmapImageRep
      NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithData:png];
      NSData *pngData = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}] ?: png;
      NSString *artifactId = randomHexToken(8);
      NSString *dir = [[weakSelf nativeDataDir] stringByAppendingPathComponent:@"preview-artifacts"];
      [[NSFileManager defaultManager] createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
      NSString *path = [[dir stringByAppendingPathComponent:artifactId] stringByAppendingString:@".png"];
      [pngData writeToFile:path atomically:YES];
      [weakSelf replyToId:replyId result:@{
        @"id": artifactId, @"tabId": tabId, @"path": path, @"mimeType": @"image/png",
        @"sizeBytes": @(pngData.length),
        @"createdAt": [[NSISO8601DateFormatter new] stringFromDate:[NSDate date]],
      }];
    }];
    return;
  } else if (strEq(op, @"preview.pickElement")) {
    self.pendingPickTabId = tabId;
    NSString *script = [NSString stringWithFormat:
        @"(function(){ if (window.__p0Picking) return; window.__p0Picking = true;"
         " var handler = function(e){ window.__p0Picking = false; document.removeEventListener('click', handler, true);"
         " var el = e.target; var payload = { pageUrl: location.href, pageTitle: document.title || null, tagName: (el.tagName||'').toLowerCase(), selector: null, htmlPreview: (el.outerHTML||'').slice(0,512), componentName: null, source: null, stack: [], styles: '', pickedAt: new Date().toISOString() };"
         " try { window.webkit.messageHandlers.p0guest.postMessage(JSON.stringify({ tabId: %@, kind: 'picked', payload: payload })); } catch(err){} };"
         " document.addEventListener('click', handler, true); })();",
        [self jsStringLiteral:tabId]];
    [tab.webView evaluateJavaScript:script completionHandler:^(id result, NSError *error) {
      (void)result;
      if (error) [self replyToId:replyId error:error.localizedDescription];
      // Reply arrives async via p0guest message (see below); if user cancels, cancelPickElement resolves nil.
      // Store reply id keyed by tab for the guest handler.
      self.pendingPickReplyId = replyId;
      self.pendingPickTabId = tabId;
    }];
    return;
  } else {
    [self replyToId:replyId error:[NSString stringWithFormat:@"preview op not implemented: %@", op]];
    return;
  }
  [self replyToId:replyId result:@YES];
  [self emitPreviewState:tab];
}

#pragma mark - WKScriptMessageHandler

- (void)userContentController:(WKUserContentController *)userContentController didReceiveScriptMessage:(WKScriptMessage *)message {
  (void)userContentController;
  if ([message.name isEqualToString:@"p0guest"]) {
    P0PreviewTab *picking = self.pendingPickTabId ? self.previewTabs[self.pendingPickTabId] : nil;
    if (!picking || message.webView != picking.webView) return;
    NSString *body = [message.body isKindOfClass:[NSString class]] ? message.body : @"";
    NSData *data = [body dataUsingEncoding:NSUTF8StringEncoding];
    id json = data.length > 0 ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    if ([json isKindOfClass:[NSDictionary class]] && [json[@"kind"] isEqualToString:@"picked"]) {
      NSInteger replyId = self.pendingPickReplyId;
      self.pendingPickReplyId = -1;
      self.pendingPickTabId = nil;
      if (replyId >= 0) [self replyToId:replyId result:json[@"payload"] ?: [NSNull null]];
    }
    return;
  }
  if (![message.name isEqualToString:@"p0native"]) return;
  // WebKit exposes the handler to every frame, MCP apps and HTML previews included.
  WKSecurityOrigin *origin = message.frameInfo.securityOrigin;
  if (message.webView != self.webView || !message.frameInfo.isMainFrame ||
      ![self isAppOriginScheme:origin.protocol host:origin.host port:origin.port]) return;
  NSString *body = [message.body isKindOfClass:[NSString class]] ? message.body : @"";
  NSData *data = [body dataUsingEncoding:NSUTF8StringEncoding];
  id parsed = data.length > 0 ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
  if (![parsed isKindOfClass:[NSDictionary class]]) return;
  NSInteger idNum = [parsed[@"id"] integerValue];
  NSString *op = parsed[@"op"];
  NSString *payloadJson = [parsed[@"payload"] isKindOfClass:[NSString class]] ? parsed[@"payload"] : @"null";
  NSData *payloadData = [payloadJson dataUsingEncoding:NSUTF8StringEncoding];
  id payload = payloadData.length > 0 ? [NSJSONSerialization JSONObjectWithData:payloadData options:NSJSONReadingFragmentsAllowed error:nil] : nil;
  if (strEq(op, @"debug.log")) {
    [self logLine:[NSString stringWithFormat:@"[web] %@", payloadJson]];
    return;
  }
  dispatch_async(dispatch_get_main_queue(), ^{
    [self handleOp:op payload:payload replyId:idNum];
  });
}

#pragma mark - WKNavigationDelegate (main + previews share delegate)

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
  for (P0PreviewTab *tab in self.previewTabs.allValues) {
    if (tab.webView == webView) { decisionHandler(WKNavigationActionPolicyAllow); return; }
  }
  // The app window and its pop-outs carry the bridge, so their own page never leaves the app.
  NSURL *url = navigationAction.request.URL;
  BOOL isBlank = strEq(url.scheme, @"about");
  BOOL allowed = isBlank || (navigationAction.targetFrame.isMainFrame ? [self isAppURL:url] : isWebUrl(url));
  // Only a link the person clicked in the app itself leaves for another app.
  if (!allowed && isWebUrl(url) && navigationAction.sourceFrame.isMainFrame &&
      navigationAction.navigationType == WKNavigationTypeLinkActivated) {
    [[NSWorkspace sharedWorkspace] openURL:url];
  }
  decisionHandler(allowed ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
  (void)navigation;
  if (webView == self.webView) {
    [self.window makeKeyAndOrderFront:nil];
    return;
  }
  for (P0PreviewTab *tab in self.previewTabs.allValues) {
    if (tab.webView == webView) { [self emitPreviewState:tab]; break; }
  }
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
  (void)navigation;
  if (webView == self.webView) {
    [self logLine:[NSString stringWithFormat:@"main navigation failed: %@", error.localizedDescription]];
    return;
  }
  for (P0PreviewTab *tab in self.previewTabs.allValues) {
    if (tab.webView == webView) {
      tab.title = webView.URL.absoluteString ?: @"";
      [self emitPreviewState:tab];
      break;
    }
  }
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
  (void)navigation;
  if (webView != self.webView) {
    for (P0PreviewTab *tab in self.previewTabs.allValues) {
      if (tab.webView == webView) { [self emitPreviewState:tab]; break; }
    }
  }
}

- (void)webView:(WKWebView *)webView didStartProvisionalNavigation:(WKNavigation *)navigation {
  (void)navigation;
  if (webView != self.webView) {
    for (P0PreviewTab *tab in self.previewTabs.allValues) {
      if (tab.webView == webView) { [self emitPreviewState:tab]; break; }
    }
  }
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
  [self logLine:@"web content process terminated — reloading"];
  [webView reload];
}

#pragma mark - WKUIDelegate

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
     forNavigationAction:(WKNavigationAction *)navigationAction windowFeatures:(WKWindowFeatures *)windowFeatures {
  NSString *name = navigationAction.targetFrame == nil ? self.pendingPopoutName : nil;
  (void)name;
  if (webView == self.webView && self.pendingPopoutName.length > 0) {
    self.pendingPopoutName = nil;
    WKWebView *child = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 900, 700) configuration:configuration];
    child.navigationDelegate = self;
    child.UIDelegate = self;
    NSWindow *win = [[NSWindow alloc] initWithContentRect:child.frame styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable) backing:NSBackingStoreBuffered defer:NO];
    win.contentView = child;
    [win makeKeyAndOrderFront:nil];
    [self.popoutWindows addObject:win];
    return child;
  }
  // Deny arbitrary popups; open http(s) externally.
  NSURL *url = navigationAction.request.URL;
  if (url && (strEq(url.scheme, @"http") || strEq(url.scheme, @"https"))) {
    [[NSWorkspace sharedWorkspace] openURL:url];
  }
  return nil;
}

- (void)webView:(WKWebView *)webView runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))completionHandler {
  NSAlert *alert = [[NSAlert alloc] init];
  alert.messageText = message ?: @"";
  alert.alertStyle = NSAlertStyleInformational;
  [alert runModal];
  completionHandler();
}

- (void)webView:(WKWebView *)webView runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))completionHandler {
  NSAlert *alert = [[NSAlert alloc] init];
  alert.messageText = message ?: @"";
  [alert addButtonWithTitle:@"OK"];
  [alert addButtonWithTitle:@"Cancel"];
  completionHandler([alert runModal] == NSAlertFirstButtonReturn);
}

- (void)webView:(WKWebView *)webView runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt defaultText:(NSString *)defaultText initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSString *))completionHandler {
  NSAlert *alert = [[NSAlert alloc] init];
  alert.messageText = prompt ?: @"";
  NSTextField *field = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 300, 24)];
  field.stringValue = defaultText ?: @"";
  alert.accessoryView = field;
  [alert addButtonWithTitle:@"OK"];
  [alert addButtonWithTitle:@"Cancel"];
  NSModalResponse resp = [alert runModal];
  completionHandler(resp == NSAlertFirstButtonReturn ? field.stringValue : nil);
}

#pragma mark - NSWindowDelegate

- (void)windowDidEndLiveResize:(NSNotification *)notification {
  (void)notification;
  NSString *action = [NSString stringWithFormat:@"{\"kind\":\"window.set_bounds\",\"width\":%.0f,\"height\":%.0f}",
      self.window.frame.size.width, self.window.frame.size.height];
  [self coreDispatch:action];
}

- (void)windowWillEnterFullScreen:(NSNotification *)notification {
  (void)notification;
  [self fireEvent:@"window.fullscreen" data:@{@"fullscreen": @YES}];
}

- (void)windowWillExitFullScreen:(NSNotification *)notification {
  (void)notification;
  [self fireEvent:@"window.fullscreen" data:@{@"fullscreen": @NO}];
}

#pragma mark - app lifecycle

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  (void)notification;
  fprintf(stderr, "[p0native] applicationDidFinishLaunching home=%s port=%u\n", self.nativeHome.UTF8String, self.serverPort);
  fflush(stderr);
  [self buildMenus];

  NSRect frame = NSMakeRect(120, 120, 1380, 880);
  self.window = [[NSWindow alloc] initWithContentRect:frame
      styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable)
      backing:NSBackingStoreBuffered defer:NO];
  self.window.title = @"p0code Native";
  self.window.minSize = NSMakeSize(860, 600);
  self.window.titlebarAppearsTransparent = YES;
  self.window.titleVisibility = NSWindowTitleHidden;
  self.window.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
  self.window.delegate = self;
  [self.window setFrameAutosaveName:@"p0native-main"];
  self.window.releasedWhenClosed = NO;

  WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
  cfg.applicationNameForUserAgent = [NSString stringWithFormat:@"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15 p0codeNative/%@",
      [NSBundle mainBundle].infoDictionary[@"CFBundleShortVersionString"] ?: @"0.0.1"];
  WKUserContentController *ucc = cfg.userContentController;
  [ucc addScriptMessageHandler:self name:@"p0native"];
  [ucc addScriptMessageHandler:self name:@"p0guest"];
  NSString *bridgeScript = nil;
  @try { bridgeScript = [self buildBridgeScript]; }
  @catch (NSException *ex) { fprintf(stderr, "[p0native] buildBridgeScript exception: %s %s\n", ex.name.UTF8String, ex.reason.UTF8String); fflush(stderr); bridgeScript = @"window.__p0BridgeError = true;"; }
  WKUserScript *script = [[WKUserScript alloc] initWithSource:bridgeScript injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES];
  [ucc addUserScript:script];

  self.webView = [[WKWebView alloc] initWithFrame:self.window.contentView.bounds configuration:cfg];
  self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  self.webView.navigationDelegate = self;
  self.webView.UIDelegate = self;
  if (@available(macOS 13.3, *)) { self.webView.inspectable = YES; }
  self.window.contentView = self.webView;
  [self.window makeKeyAndOrderFront:nil];

  // Server boot is synchronous-ish (poll health) but keep UI paint first.
  // Hold an activity assertion: launched from a terminal, App Nap otherwise
  // throttles the global-queue boot block indefinitely.
  self.bootActivity = [[NSProcessInfo processInfo] beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep reason:@"boot local p0code server"];
  fprintf(stderr, "[p0native] dispatching server boot block\n");
  fflush(stderr);
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    fprintf(stderr, "[p0native] server boot block starting\n");
    fflush(stderr);
    BOOL skip = [envOr(@"P0_NATIVE_SKIP_SERVER", @"") isEqualToString:@"1"];
    BOOL ok = YES;
    if (!skip) ok = [self startServer];
    if (!skip && ok) [self ensureBearerAccessToken];
    dispatch_async(dispatch_get_main_queue(), ^{
      NSURL *appURL = self.appURL;
      [self logLine:[NSString stringWithFormat:@"loading %@ (serverOk=%@)", appURL.absoluteString, ok ? @"YES" : @"NO"]];
      // Rebuild bride script with exchanged bearer now available: reload with fresh config is
      // overkill for v1 — the injected bootstrapToken falls back to the bootstrap token and
      // getLocalEnvironmentBearerToken exchanges on demand. If we exchanged already, inject now:
      if (self.bearerAccessToken.length > 0) {
        NSString *fresh = [self buildBridgeScript];
        WKUserScript *freshScript = [[WKUserScript alloc] initWithSource:fresh injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES];
        [self.webView.configuration.userContentController addUserScript:freshScript];
      }
      [self.webView loadRequest:[NSURLRequest requestWithURL:appURL]];
      if ([envOr(@"P0_NATIVE_SMOKE", @"") isEqualToString:@"1"]) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(9 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
          NSString *smokeJs =
              @"(async function(){"
               " var out = { bridgeType: typeof window.desktopBridge };"
               " try { out.platform = window.desktopBridge.getClientPlatform(); } catch(e) { out.platformErr = String(e); }"
               " try { out.zoom = window.desktopBridge.getWindowZoomFactor(); } catch(e) { out.zoomErr = String(e); }"
               " try { out.bootstraps = window.desktopBridge.getLocalEnvironmentBootstraps().length; } catch(e) { out.bootErr = String(e); }"
               " try { var t = await window.desktopBridge.getLocalEnvironmentBearerToken(); out.bearerLen = t ? t.length : 0; } catch(e) { out.bearerErr = String(e); }"
               " try { out.branding = window.desktopBridge.getAppBranding(); } catch(e) { out.brandingErr = String(e); }"
               " try { out.title = document.title; out.bodyTextLen = document.body ? document.body.innerText.length : 0; out.bodyTextHead = document.body ? document.body.innerText.slice(0, 300) : ''; } catch(e) {}"
               " try { window.webkit.messageHandlers.p0native.postMessage(JSON.stringify({ id: 0, op: 'debug.log', payload: 'SMOKE_RESULT ' + JSON.stringify(out) })); } catch(e) {}"
               " })()";
          [self.webView evaluateJavaScript:smokeJs completionHandler:^(id result, NSError *error) {
            fprintf(stderr, "[p0native-smoke] %s %s\n", error ? error.localizedDescription.UTF8String : "", result ? [result description].UTF8String : "(nil)");
            fflush(stderr);
            // Also save a PNG snapshot next to the native home for visual verification.
            WKSnapshotConfiguration *snapCfg = [[WKSnapshotConfiguration alloc] init];
            [self.webView takeSnapshotWithConfiguration:snapCfg completionHandler:^(NSImage *image, NSError *snapErr) {
              if (image && !snapErr) {
                NSData *tiff = [image TIFFRepresentation];
                NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithData:tiff];
                NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                NSString *shotPath = envOr(@"P0_NATIVE_SMOKE_PNG", [self.nativeHome stringByAppendingPathComponent:@"smoke.png"]);
                [png writeToFile:shotPath atomically:YES];
                fprintf(stderr, "[p0native-smoke] snapshot written to %s (%lu bytes)\n", shotPath.UTF8String, (unsigned long)png.length);
                fflush(stderr);
              }
            }];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
              [NSApp terminate:nil];
            });
          }];
        });
      }
      if (self.lastOpenedUrl.length > 0) {
        [self fireEvent:@"weblinks.open" data:@{@"url": self.lastOpenedUrl}];
      }
    });
  });
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
  (void)sender;
  return YES;
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
  (void)sender;
  [self saveNativeState];
  [self stopServer];
  return NSTerminateNow;
}

- (void)application:(NSApplication *)application openURLs:(NSArray<NSURL *> *)urls {
  (void)application;
  for (NSURL *url in urls) {
    self.lastOpenedUrl = url.absoluteString;
    [self logLine:[NSString stringWithFormat:@"openURL %@", url.absoluteString]];
    [self fireEvent:@"weblinks.open" data:@{@"url": url.absoluteString}];
  }
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
  (void)sender; (void)flag;
  [self.window makeKeyAndOrderFront:nil];
  return YES;
}

@end

static int runSelfTest(void) {
  core_set_panic_sink(on_core_panic, NULL);
  core_init();
  const uint8_t *ptr = NULL;
  size_t len = 0;
  const char *act = "{\"kind\":\"server.set_port\",\"port\":4123}";
  core_dispatch_json((const uint8_t *)act, strlen(act), &ptr, &len);
  BOOL dispatchOk = (len >= 17 && memmem(ptr, len, "\"serverPort\":4123", 17) != NULL);
  core_reset_results();
  const char *poison = "not json at all {{{";
  core_dispatch_json((const uint8_t *)poison, strlen(poison), &ptr, &len);
  BOOL poisonSafe = (len >= 17 && memmem(ptr, len, "\"serverPort\":4123", 17) != NULL);
  core_reset_results();
  core_build_backend_bootstrap_json(4123, (const uint8_t *)"127.0.0.1", 9,
      (const uint8_t *)"/tmp/home", 10, (const uint8_t *)"abc123", 6,
      (const uint8_t *)"", 0, false, 443, &ptr, &len);
  BOOL bootstrapOk = (len >= 32 && memmem(ptr, len, "\"desktopBootstrapToken\":\"abc123\"", 32) != NULL);
  core_reset_results();
  const char *raw = "localhost:5173";
  core_normalize_preview_url((const uint8_t *)raw, strlen(raw), &ptr, &len);
  BOOL urlNormOk = (len >= 7 && memmem(ptr, len, "http://", 7) != NULL);
  core_reset_results();
  BOOL ok = dispatchOk && poisonSafe && bootstrapOk && urlNormOk;
  printf("{\"ok\":%s,\"abiVersion\":%u,\"buildId\":\"%016llx\",\"dispatchOk\":%s,\"poisonSafe\":%s,\"bootstrapOk\":%s,\"urlNormOk\":%s}\n",
         ok ? "true" : "false", core_abi_version(), (unsigned long long)core_build_id(),
         dispatchOk ? "true" : "false", poisonSafe ? "true" : "false",
         bootstrapOk ? "true" : "false", urlNormOk ? "true" : "false");
  return ok ? 0 : 1;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc > 1 && strcmp(argv[1], "--self-test") == 0) {
      core_set_panic_sink(on_core_panic, NULL);
      core_init();
      int rc = runSelfTest();
      core_collect();
      return rc;
    }
    if (argc > 1 && (strcmp(argv[1], "--version") == 0 || strcmp(argv[1], "-v") == 0)) {
      printf("p0code-native %s\n", [[NSBundle mainBundle].infoDictionary[@"CFBundleShortVersionString"] UTF8String] ?: "0.0.1-experimental.1");
      return 0;
    }
    core_set_panic_sink(on_core_panic, NULL);
    core_init();

    P0AppDelegate *delegate = [[P0AppDelegate alloc] init];

    NSString *homeEnv = envOr(@"P0_NATIVE_HOME", @"");
    if (homeEnv.length > 0) {
      delegate.nativeHome = homeEnv;
    } else {
      NSString *appSupport = [NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES) firstObject] ?: NSTemporaryDirectory();
      delegate.nativeHome = [appSupport stringByAppendingPathComponent:@"p0code-native"];
    }
    [[NSFileManager defaultManager] createDirectoryAtPath:delegate.nativeHome withIntermediateDirectories:YES attributes:nil error:nil];

    NSDictionary *saved = [delegate loadNativeState];
    delegate.exposureMode = saved[@"exposureMode"] ?: @"local-only";
    delegate.tailscaleServeEnabled = [saved[@"tailscaleServeEnabled"] boolValue];
    delegate.tailscaleServePort = [saved[@"tailscaleServePort"] integerValue] > 0 ? [saved[@"tailscaleServePort"] integerValue] : 443;
    delegate.localEnvEnabled = saved[@"localEnvironmentEnabled"] ? [saved[@"localEnvironmentEnabled"] boolValue] : YES;
    delegate.updateChannel = saved[@"updateChannel"] ?: @"latest";
    delegate.previewTabs = [NSMutableDictionary dictionary];
    delegate.popoutWindows = [NSMutableArray array];
    delegate.pendingPickReplyId = -1;

    NSString *portEnv = envOr(@"P0_NATIVE_PORT", @"");
    uint16_t port = portEnv.length > 0 ? (uint16_t)[portEnv intValue] : pickFreePort();
    if (port == 0) port = 4127;
    delegate.serverPort = port;
    BOOL skipServer = [envOr(@"P0_NATIVE_SKIP_SERVER", @"") isEqualToString:@"1"];
    delegate.bootstrapToken = skipServer ? envOr(@"P0_NATIVE_BOOTSTRAP_TOKEN", @"") : randomHexToken(32);

    NSApplication *app = [NSApplication sharedApplication];
    app.delegate = delegate;
    [app setActivationPolicy:NSApplicationActivationPolicyRegular];
    [app run];
  }
  return 0;
}
