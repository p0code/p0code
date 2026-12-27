# Databases

p0server can run a shared Postgres 17 or MySQL 8.4 server, or hold the URL of an external database such as Neon. An administrator adds databases and approves apps in the signed-in panel. An approved app can then be linked from the panel, the deploy API or MCP, and finds its connection URL in `DATABASE_URL`.

## What apps get

- **Managed:** each app gets its own database and login on the shared server. The server has no published port. It is reachable only over a private Docker network that linked apps join.
- **External:** every approved app receives the same URL. Add one entry per app when apps need separate credentials.

The link belongs to the app, so deploys, variable changes and rollbacks keep it. An app that sets its own `DATABASE_URL` cannot be linked, and p0server refuses a rollback that would bring that variable back while a database is linked. A default `DATABASE_URL` built into the image is replaced.

## Revoking access

Unlink the app first, then revoke its approval in the panel. Unlinking alone leaves the approval in place.

- **Managed:** the database must be running. Revoking approval locks that app's login and disconnects its sessions. Approving and linking it again issues a new password and restores access to its existing data.
- **External:** revoking approval prevents future links. To invalidate a saved connection string, rotate the password at the provider, replace the URL in the panel and redeploy the apps still using it.

## Limits

- One linked database per app.
- p0server never deletes a managed database or its volume, and has no action for it. Removing or unlinking an app keeps its data and its approval.
- There are no backups, restores, or major version upgrades. Back up with `pg_dump` or `mysqldump` through `docker exec`.
- `state.json` holds the credentials in plain text with mode 0600, like app variables. Back it up securely. An older p0server drops database entries when it saves this file, so restore a backup of it after a downgrade and upgrade.
- Docker administrators can read credentials with `docker inspect`. API and MCP tokens cover every app, so anyone who can deploy to an approved app can run code that reads its `DATABASE_URL`.
- Current credentials are removed from logs that p0server returns. This cannot catch a password that an app encodes or splits, or an external password shorter than six characters. `docker logs` on the server is not filtered.
- Apps on the shared Postgres server can see the names of other databases and logins, but cannot connect to those databases.
- External URLs are checked for format, not for connectivity. After changing one, redeploy the linked apps.
- An app stays up while its database is stopped, but linking needs the database to be running.
