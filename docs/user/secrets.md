# Secrets

Save a secret on a single machine or connect an external secret provider. Settings store a
reference in either case. Agents can also ask for a secret in a private card in chat.

Web and desktop show **Settings → Secrets** by default on updated p0code servers. To hide the provider picker, set `T3CODE_FEATURE_FLAGS=secret_providers=0` on the server and restart it. Hiding the picker leaves existing references in effect.

## Save a local secret

1. In **Settings → Secrets**, select **All projects** and the machine that should keep the secret.
   If you choose a remote machine, p0code sends the value to that server. Check the machine
   name before saving and use a trusted connection.
2. Under **Local secrets**, select **Add secret**, give it a name such as `OPENAI_API_KEY`, and
   enter the value. You need permission to manage providers.
3. In **Settings → Providers** on the same machine, add a sensitive environment variable, open its
   source menu, choose **Local secret** and select the saved name. Start a new session to use it.

The value stays in the selected machine's OS keychain even if the general credentials setting
says **files**. p0code does not sync these values, copy them between machines or send them to
a password manager. If the keychain is unavailable or locked, unlock it on the selected machine
and retry. On Linux this needs a working Secret Service session.

Only names are listed. **Replace** changes the stored value. Before using **Remove**, clear
each field that still references it. A provider or command given the value can read it and send
it to a service. Running processes may keep a previous value. Rotate the credential at its source
if you need to invalidate it. Saving a local secret by itself gives no thread access. To grant
a credential to one bot or thread, see [thread keys](#give-one-thread-or-bot-a-reusable-key).

## Add a secret to a message

On web, desktop or mobile, choose **Add a secret** from the attachment menu or select
**/secret** in the composer. Enter a name such as `SERVICE_TOKEN` and the value. If you have
permission to manage providers, you can also select a configured 1Password or Bitwarden reference.
This requires a server that supports composer secrets.

**Add to message** writes the value immediately to an owner-only file on the thread's machine.
The draft gets the name and file path. Removing the reference or discarding the draft does
not delete the file. Files expire after 24 hours. The agent and other processes running as
the same OS user can read them, so use a credential with only the permissions the task needs.
For credentials you want to reuse later, see the thread key instructions below.

## Connect 1Password

p0code reads 1Password secrets with the
[1Password CLI](https://developer.1password.com/docs/cli/) (`op`), so `op` must be installed and
signed in on the machine that runs the p0code server. When you use p0code on another machine or
from your phone, that is the remote machine, not the device in front of you.

1. Open **Settings → Secrets → Add provider** (configured per environment).
2. Enter a name and the 1Password account shorthand, sign-in address (without `https://`), or ID from `op account list`.

## Connect Bitwarden Secrets Manager

p0code reads secrets with the
[Secrets Manager CLI](https://bitwarden.com/help/secrets-manager-cli/) (`bws`), so `bws` must be
installed on the machine that runs the p0code server. This is Bitwarden's product for machine
credentials. Logins in a Bitwarden password vault cannot be read.

1. In Secrets Manager, create a [machine account](https://bitwarden.com/help/machine-accounts/) with
   read access to only the projects p0code needs, then create an access token for it.
2. Give the server the token, in one of two ways:
   - Set `P0CODE_BWS_ACCESS_TOKEN` in the server's environment and restart it. For a background
     service, see
     [Configure the service environment](./background-service.md#configure-the-service-environment).
   - If p0code keeps its credentials in the OS keychain (`P0CODE_SECRET_BACKEND=keychain`), run
     `p0 secrets bitwarden set` with that variable set and paste the token when asked.
     `p0 secrets bitwarden remove` deletes it.
3. For the EU cloud or your own server, also set `P0CODE_BWS_SERVER_URL`, for example
   `https://vault.bitwarden.eu`. It must start with `https://`. p0code does not use the servers or
   profiles saved with `bws config`.
4. Open **Settings → Secrets → Add provider**, pick **Bitwarden Secrets Manager** and enter a name.

The reference to a secret is its ID, such as `382580ab-1368-4e85-bfa3-b02e01400c9f`.

The token never appears in Settings, and all Bitwarden providers on a server use the same one. When
both are set, the environment variable wins over the keychain. The server removes the variable from
its own environment when it starts, so agents and terminals do not inherit it. An agent running as
the same system user is not fully isolated, though: it may be able to read files such as
`service.env`, so limit what the machine account can read.

## Use secret references

Credential fields in Settings, such as provider environment variables and credentials, source
control tokens, usage limit keys, and device host tokens, show a source picker next to the field.
Pick **Value** to save the credential itself, or pick a secret provider and enter a reference such
as `op://vault/item/field`. Copy the reference from 1Password with **Copy Secret Reference**, or the
secret's ID from Bitwarden.
Select the check button next to a reference to read it now. If it reads, providers that use it
start using the new value.

p0code reads the secret when it needs it, for example when a provider starts. Change the
credential in the secret provider and refresh to use the new value.

## When a secret cannot be read

If 1Password is locked or signed out, the provider or feature that needs the secret shows an error
naming the secret provider. Unlock 1Password on the server's machine, then select **Refresh** in
**Settings → Providers**. For Bitwarden, check that the access token is valid and that its machine
account can read the secret. p0code waits up to 45 seconds for an answer. p0code never replaces a saved credential it cannot read with another
login.

## Remove a secret provider

When you remove a secret provider in **Settings → Secrets**, p0code lists the fields that read
from it. Removing it clears those fields, so set them again before you need them. The secrets
themselves are not touched, and neither is a Bitwarden access token on the server.

## When an agent asks for a secret

When an agent calls `request_secret`, T3 Code displays a private card in the thread (web, desktop, and mobile) instead of asking you to paste into chat.

If the environment has a secret provider, the card also lets you pick it and enter a reference
instead of the value. Answering with a reference needs permission to manage providers, as saving a
reference in Settings does; a session without it sees only the value field. p0code reads the secret once, when you answer. If 1Password is locked, the
card says so and the request stays open: unlock it and try again, or enter the value.

The value never appears in the conversation. Most requests keep it from the agent too: p0code
passes it to the tool that needs it. When an agent has to run a command with the value, the card
says so instead: the value goes into a private file that the agent's commands can read for about 24
hours.

## Give one thread or bot a reusable key

On web or desktop, open the thread menu or the bot's controls and choose **Thread keys**.
Check the machine name. The p0code server on that machine needs OS keychain storage
(`P0CODE_SECRET_BACKEND=keychain`) and your session needs permission to manage providers.
If the keychain is unavailable, saving fails. File storage is disabled for this feature.

1. Add a name like `OPENAI_API_KEY` and paste the value into the private input. Leave file access
   off for tools that accept secret references.
2. Give the trusted thread Full access in Default mode. Tell it to call `request_secret` with
   `savedKey` set to the name. Give it only the name in chat. A fresh, single-use reference is
   issued each time. A child thread gets no grant.
3. For a command that needs the actual value, explicitly allow temporary file access for that key.
   This permits the agent and commands running under the same OS user to read plaintext.
   Ask the agent to use `delivery: "file"` and delete the file when finished. Never print its contents.

Keys stay in this thread's keychain scope until removed. Changing projects, moving a bot to another
profile or changing its bot status switches scopes. Returning to the original scope restores access.
Remove old keys before moving if that is undesirable. Replacing or removing a grant affects future
requests. Rotate the credential at the provider to invalidate copies or already issued references.

Use narrowly scoped keys with spending limits. A keychain protects storage on disk but cannot
guarantee confidentiality against a compromised user session. Prefer one-time requests for
administrator passwords and high-impact operations.

## Project test keys

On web and desktop, select a single named project in **Settings → Projects → Test keys** to add, replace or remove a key. Use an uppercase test credential name such as `STRIPE_TEST_KEY` or `TEST_API_TOKEN`. Only the names are listed. Managing keys requires permission to manage providers.

An agent can also request one key with `request_secret` using the variable name as the label and default delivery. When entering a value, you can choose to save a copy for the project. Leaving the checkbox off keeps the usual one-use behavior.

The server stores keys in its secret store. New project-root terminals and actions started through those terminals by a provider manager inherit the values as environment variables. Close existing terminals and open new ones after changing a key. Scratch threads and other projects do not inherit them. Use test credentials only in trusted projects. Commands and scripts in a terminal can read its environment and print values to terminal output.
