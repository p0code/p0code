"use strict";
const find = (id) => document.getElementById(id);
const providerPath = "/api/auth/provider";
const allowLists = ["emails", "domains", "usernames"];
let providerLoaded = false;
const base = "/api/deploy/docker/apps";

async function request(path, body) {
  const options =
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        };
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.message || response.statusText);
    error.status = response.status;
    throw error;
  }
  return data;
}

function button(text, callback, disabled = false) {
  const node = document.createElement("button");
  node.textContent = text;
  node.disabled = disabled;
  node.addEventListener("click", () => task(node, callback));
  return node;
}

async function task(control, callback) {
  if (control) control.disabled = true;
  find("status").textContent = "";
  try {
    await callback();
  } catch (error) {
    find("status").textContent = error.message;
  } finally {
    if (control) control.disabled = false;
  }
}

async function refresh() {
  let data;
  try {
    data = await request(base);
  } catch (error) {
    if (error.status !== 401) throw error;
    find("login").hidden = false;
    find("dashboard").hidden = true;
    find("refresh").hidden = true;
    return;
  }
  if (!providerLoaded) {
    showProvider(await request(providerPath));
    providerLoaded = true;
  }
  find("login").hidden = true;
  find("dashboard").hidden = false;
  find("refresh").hidden = false;
  const apps = find("apps");
  apps.replaceChildren();
  if (!data.engine.available) apps.textContent = data.engine.message;
  else if (!data.apps.length) apps.textContent = "No apps yet.";
  for (const app of data.apps) {
    const row = document.createElement("article");
    const title = document.createElement("p");
    title.textContent = app.name + " · " + app.state + " · " + app.image;
    row.append(title);
    if (app.url) {
      const url = new URL(app.url);
      if (["http:", "https:"].includes(url.protocol)) {
        const link = document.createElement("a");
        link.href = url.href;
        link.textContent = app.url;
        row.append(link);
      }
    }
    const controls = document.createElement("div");
    controls.className = "actions";
    const path = base + "/" + encodeURIComponent(app.name);
    for (const action of ["start", "stop", "restart", "redeploy", "rollback", "remove"]) {
      controls.append(
        button(
          action[0].toUpperCase() + action.slice(1),
          async () => {
            if (action === "remove" && !confirm("Remove " + app.name + "?")) return;
            await request(path + "/actions", { action });
            await refresh();
          },
          action === "rollback" && !app.canRollback,
        ),
      );
    }
    controls.append(
      button("Logs", async () => {
        const logs = await request(path + "/logs");
        find("log-title").textContent = app.name + " logs";
        find("logs").textContent =
          (logs.truncated ? "[Older output omitted]\n" : "") +
          (logs.lines.join("\n") || "No output yet.");
        find("log-panel").hidden = false;
      }),
    );
    controls.append(
      button(app.requireSignIn ? "Turn off sign-in" : "Require sign-in", async () => {
        if (app.requireSignIn && !confirm("Make " + app.name + " accessible without sign-in?"))
          return;
        await request(path + "/actions", { action: "sign-in", requireSignIn: !app.requireSignIn });
        await refresh();
      }),
    );
    row.append(controls);
    apps.append(row);
  }
}

find("login").addEventListener("submit", (event) => {
  event.preventDefault();
  task(event.submitter, async () => {
    await request("/api/auth/login", { code: new FormData(event.target).get("code") });
    event.target.reset();
    await refresh();
  });
});

find("deploy").addEventListener("submit", (event) => {
  event.preventDefault();
  task(event.submitter, async () => {
    const fields = new FormData(event.target);
    const body = {
      name: fields.get("name"),
      source: { _tag: "image", image: fields.get("image") },
    };
    if (fields.has("requireSignIn")) body.requireSignIn = true;
    if (fields.get("port")) body.port = Number(fields.get("port"));
    if (fields.get("subdomain")) body.subdomain = fields.get("subdomain");
    if (fields.get("env")) {
      body.env = Object.create(null);
      for (const line of fields.get("env").split(/\r?\n/)) {
        if (!line) continue;
        const separator = line.indexOf("=");
        if (separator < 1) throw new Error("Enter each environment variable as KEY=value.");
        body.env[line.slice(0, separator)] = line.slice(separator + 1);
      }
    }
    await request(base, body);
    event.target.reset();
    await refresh();
  });
});

find("refresh").addEventListener("click", () => task(find("refresh"), refresh));
task(null, refresh);

function showProvider(provider) {
  const fields = find("provider").elements;
  for (const name of ["type", "issuer", "clientId", "redirectUri"]) {
    fields[name].value = provider[name];
  }
  fields.clientSecret.value = "";
  for (const name of allowLists) fields[name].value = (provider[name] || []).join("\n");
  updateProviderFields();
}

function updateProviderFields() {
  const fields = find("provider").elements;
  fields.issuer.disabled = fields.type.value !== "oidc";
  fields.usernames.disabled = fields.type.value !== "github";
}

find("provider").elements.type.addEventListener("change", updateProviderFields);
find("provider").addEventListener("submit", (event) => {
  event.preventDefault();
  task(event.submitter, async () => {
    const fields = new FormData(event.target);
    const body = {};
    for (const name of ["type", "issuer", "clientId", "clientSecret"]) {
      body[name] = fields.get(name) || "";
    }
    for (const name of allowLists) {
      body[name] = (fields.get(name) || "")
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .filter(Boolean);
    }
    showProvider(await request(providerPath, body));
    find("status").textContent = "Sign-in settings saved.";
  });
});
