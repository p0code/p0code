// @effect-diagnostics globalTimers:off -- Renderer pairing deadline.
import { remoteInput } from "./computerUse/ShareControl.ts";
import { ipcRenderer as ipc } from "electron";

window.addEventListener("DOMContentLoaded", () => {
  document.body.innerHTML = `
<style>
body{background:#14222e;color:#eef5fb;font:14px/1.5 system-ui;margin:0;padding:0 18px 16px}
header strong{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}header{position:sticky;top:0;background:#14222e;display:flex;align-items:center;justify-content:space-between;padding:14px 0;gap:10px}
button,input,textarea,select{font:inherit;background:#243949;border:1px solid #496070;border-radius:8px;color:inherit;padding:8px;max-width:100%;box-sizing:border-box;margin:4px 0}
button{cursor:pointer;background:#88e3d3;color:#132330;font-weight:600;padding-inline:14px}
button:disabled{opacity:.45;cursor:default}#stop{background:#702e42;color:white}
textarea,video,select{width:100%}video{max-height:48vh;background:black}
pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:25vh;overflow:auto;color:#c5dce8}
small{display:block;color:#b6cedd}
</style>
<header><strong id="status">Sharing off · Closes 10 min after opening</strong><button id="stop">Stop</button></header>
<section id="pair">
Exchange codes privately with someone you trust. Codes include network addresses. Verify the sender before accepting.
<p><button id="host">Create host offer</button> <button id="join">Join as viewer</button></p>
<label id="outbox" hidden>Send this code to your peer<textarea readonly id="out"></textarea></label>
<div id="inbox" hidden><textarea maxlength="65536" id="incoming"></textarea><button id="accept">Accept code</button></div>
</section>
<section id="source" hidden>
Choose what the viewer can see. Everything visible there will be shared, including notifications. Audio is off.
<select id="sources"><option value="">Choose a screen or window…</option></select>
<button disabled id="share">Allow viewing</button></section>
<section id="control" hidden>
<p>Optional control · The viewer can request actions in one app. This also shares accessible labels and text across all its windows, even outside the video. Each request needs your approval.</p>
<input id="app" maxlength="100" placeholder="Exact running app name">
<button id="grant">Grant control…</button>
<small id="notice"></small></section>
<section id="viewer" hidden><video muted autoplay playsinline></video>
<small>View only until the host grants control. Use a fresh control ID after each action.</small>
<pre id="result"></pre>
<form hidden><select id="action"><option>snapshot</option><option>press</option><option>scroll_into_view</option><option>fill</option></select>
<input id="ref" placeholder="Control ID, e.g. c1"><input maxlength="2000" id="text" placeholder="Replacement text">
<button id="send">Request</button></form></section>`;
  const el = (id: string) => document.getElementById(id)!;
  const button = (id: string) => el(id) as HTMLButtonElement;
  const field = (id: string) => el(id) as HTMLInputElement;
  const status = (message: string) => {
    el("status").textContent = message;
  };
  const pc = new RTCPeerConnection({ iceServers: [] });
  const channel = pc.createDataChannel("controls", { negotiated: true, id: 0 });
  let host = false;
  let processing = false;
  let stream: MediaStream | undefined;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    ipc.send("share-stop");
    stream?.getTracks().forEach((track) => track.stop());
    pc.close();
  };
  button("stop").onclick = stop;
  window.addEventListener("pagehide", stop);
  ipc.on("share-revoked", () => {
    if (stopped) return;
    button("grant").disabled = false;
    el("notice").textContent = "Control ended. Grant control again to allow requests.";
    if (channel.readyState === "open") {
      channel.send(JSON.stringify({ ok: false, message: "The host ended control." }));
    }
  });
  const timer = setTimeout(stop, 180000);
  pc.onconnectionstatechange = () => {
    if (["failed", "closed", "disconnected"].includes(pc.connectionState)) stop();
  };
  pc.oniceconnectionstatechange = () => {
    if (["failed", "closed", "disconnected"].includes(pc.iceConnectionState)) stop();
  };
  channel.onclose = channel.onerror = stop;
  pc.ontrack = ({ track }) => {
    if (host || track.kind !== "video") return stop();
    document.querySelector("video")!.srcObject = new MediaStream([track]);
    track.onended = stop;
  };
  const form = document.querySelector("form")!;
  const reply = (result: unknown) => {
    if (stopped || !result) return;
    const payload = JSON.stringify(result);
    if (
      new TextEncoder().encode(payload).length > Math.min(65535, pc.sctp?.maxMessageSize ?? 65535)
    )
      return stop();
    channel.send(payload);
  };
  channel.onmessage = async ({ data }) => {
    try {
      if (typeof data !== "string" || data.length > 65535) return stop();
      if (host) {
        if (processing || !remoteInput(data)) return stop();
        processing = true;
        reply(await ipc.invoke("share-request", data));
        processing = false;
      } else {
        const result: unknown = JSON.parse(data);
        if (
          !result ||
          typeof result !== "object" ||
          !("message" in result) ||
          typeof result.message !== "string" ||
          !("ok" in result)
        )
          return stop();
        el("result").textContent = result.message;
        form.hidden = result.ok !== true;
        button("send").disabled = false;
      }
    } catch {
      stop();
    }
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    const action = field("action").value;
    if (action !== "snapshot" && !/^c[1-9]\d{0,15}$/.test(field("ref").value)) {
      field("ref").focus();
      return;
    }
    button("send").disabled = true;
    channel.send(
      JSON.stringify({
        action,
        ...(action === "snapshot" ? {} : { ref: field("ref").value }),
        ...(action === "fill" ? { text: field("text").value } : {}),
      }),
    );
  };
  channel.onopen = async () => {
    clearTimeout(timer);
    el("pair").hidden = true;
    if (!host) {
      status("Connected · Waiting for video");
      el("viewer").hidden = false;
      document.querySelector("video")!.onplaying = () =>
        status("Viewing · Closes 10 min after opening");
      return;
    }
    status("Paired · Video off");
    try {
      const sources: string[] = await ipc.invoke("share-sources");
      const select = el("sources") as HTMLSelectElement;
      sources.forEach((name, index) => select.add(new Option(name, String(index))));
      select.onchange = () => {
        button("share").disabled = !select.value;
        ipc.send("share-select", select.selectedIndex - 1);
      };
      el("source").hidden = false;
      if (!sources.length) status("No sources · Check OS capture permissions");
    } catch {
      status("Cannot list sources · Check OS permissions");
    }
  };
  button("share").onclick = async () => {
    button("share").disabled = true;

    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        audio: false,
        video: { frameRate: { ideal: 30, max: 30 } },
      });
      const track = stream.getVideoTracks()[0]!;
      if (stopped) return track.stop();
      track.onended = stop;
      track.contentHint = "detail";
      await pc
        .getSenders()
        .find((sender) => sender.track === null)!
        .replaceTrack(track);
      el("source").hidden = true;
      status("Sharing · " + (el("sources") as HTMLSelectElement).selectedOptions[0]?.text);
      el("control").hidden = false;
    } catch {
      stop();
    }
  };
  button("grant").onclick = async () => {
    if (!field("app").value.trim()) return;
    button("grant").disabled = true;
    try {
      const result: { ok: boolean; message: string } | undefined = await ipc.invoke(
        "share-grant",
        field("app").value,
      );
      reply(result);
      if (stopped) return;
      if (result?.ok) {
        el("notice").textContent =
          "Use the native bar to end control, or Stop here to end sharing.";
      } else {
        button("grant").disabled = false;
        el("notice").textContent = result?.message ?? "Control unavailable. Stop and try again.";
      }
    } catch {
      stop();
    }
  };
  async function publish() {
    await pc.setLocalDescription();
    if (pc.iceGatheringState !== "complete")
      await new Promise<void>((resolve) => {
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") resolve();
        };
      });
    field("out").value = JSON.stringify(pc.localDescription);
    el("outbox").hidden = false;
    field("out").select();
    el("inbox").hidden = !host;
    status(host ? "Offer ready · Paste viewer answer" : "Answer ready · Send to host");
  }
  function choose(isHost: boolean) {
    host = isHost;
    button("host").hidden = button("join").hidden = true;
    field("incoming").placeholder = host ? "Paste answer" : "Paste host offer";
    if (host) {
      pc.addTransceiver("video", { direction: "sendonly" });
      void publish().catch(stop);
    } else el("inbox").hidden = false;
  }
  button("host").onclick = () => choose(true);
  button("join").onclick = () => choose(false);
  button("accept").onclick = async () => {
    try {
      const code: unknown = JSON.parse(field("incoming").value);
      const type = host ? "answer" : "offer";
      if (
        !code ||
        typeof code !== "object" ||
        !("type" in code) ||
        code.type !== type ||
        !("sdp" in code) ||
        typeof code.sdp !== "string"
      )
        throw Error();
      button("accept").disabled = true;
      await pc.setRemoteDescription({ type, sdp: code.sdp });
      el("inbox").hidden = true;
      status("Connecting…");
      if (!host) await publish();
    } catch {
      status("Invalid code · Stop and pair again");
    }
  };
});
