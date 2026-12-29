// @effect-diagnostics nodeBuiltinImport:off -- Runs the built-in macOS JavaScript bridge outside an Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import * as Schema from "effect/Schema";

// findCredentialsAsync reads every password before we can filter by namespace.
// Ask Security.framework only for attributes. The interaction setting is local
// to the short-lived helper, so explicit reads in the backend can still prompt.
const listAccounts = `
ObjC.import("Security");
function run(argv) {
  if ($.SecKeychainSetUserInteractionAllowed(false) !== 0) throw Error("Could not disable interaction");
  const cf = (ref) => ObjC.castRefToObject(ref);
  const query = $.NSMutableDictionary.alloc.init;
  query.setObjectForKey(cf($.kSecClassGenericPassword), cf($.kSecClass));
  query.setObjectForKey($(argv[0]), cf($.kSecAttrService));
  query.setObjectForKey(cf($.kSecMatchLimitAll), cf($.kSecMatchLimit));
  query.setObjectForKey($(true), cf($.kSecReturnAttributes));
  query.setObjectForKey(cf($.kSecUseAuthenticationUIFail), cf($.kSecUseAuthenticationUI));
  const result = Ref();
  const status = $.SecItemCopyMatching(query, result);
  if (status === -25300) return "[]"; // errSecItemNotFound
  if (status !== 0) throw Error("Keychain lookup failed (" + status + ")");
  const matches = cf(result[0]);
  const accounts = [];
  for (let i = 0; i < matches.count; i++) {
    const account = matches.objectAtIndex(i).objectForKey(cf($.kSecAttrAccount));
    if (account.js !== undefined) accounts.push(account.js);
  }
  return JSON.stringify(accounts);
}
`;

const decodeAccounts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export async function macKeychainAccounts(service: string): Promise<ReadonlyArray<string>> {
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", listAccounts, service],
    { encoding: "utf8", env: {}, timeout: 10_000 },
  );
  return decodeAccounts(stdout);
}
