// Loads the shell's real webview delegate and bridge without its server, windows or link opening,
// and prints each op it accepts and each URL it would hand to macOS.
#define main shell_main
#include "../../macos/main.m"
#undef main
#import <objc/runtime.h>

static void print(NSString *line) { printf("%s\n", line.UTF8String); fflush(stdout); }

@interface Harness : P0AppDelegate
@end

@implementation Harness
- (void)handleOp:(NSString *)op payload:(id)payload replyId:(NSInteger)replyId {
  if ([op isEqualToString:@"preview.attachNow"]) return;
  print([@"op " stringByAppendingString:op]);
  if ([op isEqualToString:@"test.done"]) exit(0);
  if ([op hasPrefix:@"window."] || [op hasPrefix:@"storage."]) [super handleOp:op payload:payload replyId:replyId];
}
@end

static void replace(Class class, SEL selector, id block) {
  method_setImplementation(class_getInstanceMethod(class, selector), imp_implementationWithBlock(block));
}

int main(void) {
  @autoreleasepool {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    replace(object_getClass([NSWorkspace sharedWorkspace]), @selector(openURL:), ^BOOL(id workspace, NSURL *url) {
      print([@"opened " stringByAppendingString:url.absoluteString]);
      return YES;
    });
    replace([NSWindow class], @selector(makeKeyAndOrderFront:), ^(id window, id sender) {});

    Harness *shell = [Harness new];
    shell.nativeHome = envOr(@"NATIVE_HOME", @"");
    shell.bootstrapToken = @"test-token";
    shell.popoutWindows = [NSMutableArray array];
    shell.previewTabs = [NSMutableDictionary dictionary];

    WKWebViewConfiguration *configuration = [WKWebViewConfiguration new];
    configuration.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
    [configuration.userContentController addScriptMessageHandler:shell name:@"p0native"];
    [configuration.userContentController addUserScript:
        [[WKUserScript alloc] initWithSource:[shell buildBridgeScript]
                               injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                            forMainFrameOnly:YES]];
    // Without the navigation delegate, to see what a foreign page that got through would hold.
    WKWebView *unguarded = [[WKWebView alloc] initWithFrame:NSZeroRect configuration:configuration];
    [unguarded loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:envOr(@"FOREIGN_URL", @"")]]];

    shell.webView = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 800, 600) configuration:configuration];
    shell.webView.navigationDelegate = shell;
    shell.webView.UIDelegate = shell;
    [shell.webView loadRequest:[NSURLRequest requestWithURL:shell.appURL]];
    [NSApp run];
  }
}
