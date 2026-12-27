// @effect-diagnostics globalTimers:off -- Renderer pairing deadline.
import type {
  EnvironmentId,
  ScreenShareDelivery,
  ScreenShareEndReason,
  ScreenShareSignal,
} from "@t3tools/contracts";
// @effect-diagnostics cryptoRandomUUID:off -- Local viewer grant identifiers in the sandboxed sharing panel.
import { remoteCancel, remoteInput } from "./computerUse/ShareControl.ts";
import { isOwnScreenOffer } from "./computerUse/OwnScreen.ts";
import { decodeScreenShareCode } from "./computerUse/ScreenShareCode.ts";
import { ipcRenderer as ipc } from "electron";

function endReasonText(reason: ScreenShareEndReason): string {
  switch (reason) {
    case "host-stopped":
      return "The host stopped sharing.";
    case "host-declined":
      return "The host declined.";
    case "view-request-unanswered":
      return "The request to view went unanswered.";
    case "viewer-left":
      return "The viewer left.";
    case "viewer-disconnected":
      return "The viewer disconnected.";
    case "connection-lost":
      return "The connection was lost.";
    case "connect-failed":
      return "The connection could not start.";
    case "connect-timeout":
      return "The connection timed out.";
    case "source-ended":
      return "The shared screen or window closed.";
    case "relay-closed":
      return "The connection to the environment closed.";
    case "sharing-disabled":
      return "Screen sharing was turned off on this environment.";
  }
}

const OWN_SCREEN = "This is the computer you are using. Stop and pair with a different one.";

window.addEventListener("DOMContentLoaded", () => {
  document.body.innerHTML = `
<style>
[hidden]{display:none!important}
body{background:#14222e;color:#eef5fb;font:14px/1.5 system-ui;margin:0;padding:0 18px 16px}
header strong{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}header{position:sticky;top:0;background:#14222e;display:flex;align-items:center;justify-content:space-between;padding:14px 0;gap:10px}
button,input,textarea,select{font:inherit;background:#243949;border:1px solid #496070;border-radius:8px;color:inherit;padding:8px;max-width:100%;box-sizing:border-box;margin:4px 0}
button{cursor:pointer;background:#88e3d3;color:#132330;font-weight:600;padding-inline:14px}
button:disabled{opacity:.45;cursor:default}#stop{background:#702e42;color:white}
textarea,video,select{width:100%}video{max-height:48vh;background:black}
pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:25vh;overflow:auto;color:#c5dce8}
small{display:block;color:#b6cedd}
#signedin{border-top:1px solid #345060;margin-top:12px;padding-top:10px}
#relay-join-box{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
#relay-join-box input{flex:1 1 150px}
header strong{flex:1}
.view #host,.view #relay-host{display:none}
.view video{max-height:calc(100vh - 130px)}
</style>
<header><strong id="status">Sharing off · Closes 10 min after opening</strong><button id="chat" hidden>Return to chat</button><button id="stop">Stop</button></header>
<section id="pair">
Exchange codes privately with someone you trust. Codes include network addresses. Verify the sender before accepting.
<p><button id="host">Create host offer</button> <button id="join">Join as viewer</button></p>
<label id="outbox" hidden>Send this code to your peer<textarea readonly id="out"></textarea></label>
<div id="inbox" hidden><textarea maxlength="65536" id="incoming"></textarea><button id="accept">Accept code</button></div>
<div id="signedin">
<strong>Signed-in pairing</strong>
<small>Both computers must be signed in to the same environment and turn on Settings → Labs → Screen sharing. You approve each viewer here. No screen pixels flow until you accept a viewer and pick a source.</small>
<p><button id="relay-host">Host with sign-in</button></p>
<label id="relay-outbox" hidden>Share this code with the viewer<textarea readonly id="relay-code"></textarea></label>
<div id="relay-join-box">
<input id="relay-code-in" maxlength="512" placeholder="Share code">
<input id="relay-name" maxlength="64" placeholder="Your name">
<button id="relay-join">Join with sign-in</button>
</div>
<div id="relay-request" hidden><button id="relay-accept">Accept viewer</button> <button id="relay-decline">Decline</button></div>
<small id="relay-status"></small>
</div>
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
<button id="send">Request</button></form></section>
<section id="agent" hidden>
<p>Optional local agent · Choose a local full-access thread that may request steps on the shared computer. The host still approves every step. Stop or disconnect ends this permission.</p>
<select id="agentThread"><option value="">Choose a local full-access thread…</option></select>
<button id="agentAllow" disabled>Allow agent</button>
<button id="agentStop" hidden>Stop agent</button>
<small id="agentNotice"></small></section>`;
  const el = (id: string) => document.getElementById(id)!;
  const button = (id: string) => el(id) as HTMLButtonElement;
  const field = (id: string) => el(id) as HTMLInputElement;
  const status = (message: string) => {
    el("status").textContent = message;
  };
  const relayStatus = (message: string) => {
    el("relay-status").textContent = message;
  };
  const pairingChoices = ["host", "join", "relay-host", "relay-join"].map(button);
  if (location.hash === "#view") {
    status("View another computer · Closes 10 min after opening");
    document.body.classList.add("view");
    el("chat").hidden = false;
    button("chat").onclick = () => ipc.send("share-return-to-chat");
  }
  const pc = new RTCPeerConnection({ iceServers: [] });
  const channel = pc.createDataChannel("controls", { negotiated: true, id: 0 });
  const peerId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  let host = false;
  let pairingMode: "manual" | "relay" | null = null;
  let relayActive = false;
  let relayReady = false;
  let relaySessionId: string | undefined;
  let relayViewerName: string | undefined;
  let relayJoinSent = false;
  let relayOfferSent = false;
  let relayAnswering = false;
  let pendingRelayViewer: { readonly name: string; readonly fromSession: string } | undefined;
  let processing = false;
  let stream: MediaStream | undefined;
  let stopped = false;
  let hostControl = false;
  let manualPending = false;
  let agentGrant: { peerId: string; sessionId: string; grantId: string } | undefined;
  let pendingAgentStep: string | undefined;
  const agentThread = el("agentThread") as HTMLSelectElement;
  const agentNotice = (message: string) => {
    el("agentNotice").textContent = message;
  };
  const refreshAgent = () => {
    const open = channel.readyState === "open" && !stopped && !host;
    agentThread.disabled = Boolean(agentGrant) || !hostControl || !open;
    button("agentAllow").disabled = !(
      open &&
      hostControl &&
      !agentGrant &&
      agentThread.value !== ""
    );
    button("agentStop").hidden = !agentGrant;
    button("agentStop").disabled = !agentGrant;
  };
  const cancelHostStep = () => {
    if (host || stopped || channel.readyState !== "open") return;
    hostControl = false;
    form.hidden = true;
    refreshAgent();
    try {
      channel.send(JSON.stringify({ action: "cancel" }));
    } catch {
      stop();
    }
  };
  const revokeAgent = (message?: string) => {
    const binding = agentGrant;
    agentGrant = undefined;
    if (binding) ipc.send("share-agent-revoke", binding);
    const pending = pendingAgentStep;
    pendingAgentStep = undefined;
    if (pending) {
      cancelHostStep();
      ipc.send("share-agent-step-result", {
        requestId: pending,
        ok: false,
        message: message ?? "Shared computer control ended.",
      });
    }
    if (message) agentNotice(message);
    refreshAgent();
  };

  const lockPairingChoices = () => {
    for (const choice of pairingChoices) choice.hidden = true;
    field("relay-code-in").disabled = true;
    field("relay-name").disabled = true;
  };

  const resetRelayStart = (message: string) => {
    pairingMode = null;
    host = false;
    relayActive = false;
    relayReady = false;
    relaySessionId = undefined;
    relayViewerName = undefined;
    relayJoinSent = false;
    relayOfferSent = false;
    relayAnswering = false;
    pendingRelayViewer = undefined;
    el("relay-outbox").hidden = true;
    el("relay-request").hidden = true;
    el("relay-join-box").hidden = false;
    for (const choice of pairingChoices) choice.hidden = false;
    field("relay-code-in").disabled = false;
    field("relay-name").disabled = false;
    relayStatus(message);
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    relayActive = false;
    relayReady = false;
    const sessionId = relaySessionId;
    relaySessionId = undefined;
    if (sessionId !== undefined) void ipc.invoke("share-relay-close").catch(() => undefined);
    revokeAgent("Sharing stopped.");
    ipc.send("share-stop");
    stream?.getTracks().forEach((track) => track.stop());
    pc.close();
  };

  const failRelay = (message: string) => {
    relayStatus(message);
    status("Signed-in pairing ended");
    stop();
  };

  async function sendRelaySignal(signal: ScreenShareSignal): Promise<void> {
    const sessionId = relaySessionId;
    if (sessionId === undefined) throw new Error("No signed-in pairing is active.");
    const result = (await ipc.invoke("share-relay-send", {
      sessionId,
      to: host ? "viewer" : "host",
      signal,
    })) as { readonly ok?: unknown; readonly message?: unknown } | undefined;
    if (result?.ok !== true) {
      throw new Error(
        typeof result?.message === "string" ? result.message : "Could not send pairing signal.",
      );
    }
  }

  async function subscribeRelay(
    sessionId: string,
    role: "host" | "viewer",
    environmentId: EnvironmentId,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
    let result: { readonly ok?: unknown; readonly message?: unknown } | undefined;
    try {
      result = (await ipc.invoke("share-relay-subscribe", {
        sessionId,
        role,
        environmentId,
      })) as { readonly ok?: unknown; readonly message?: unknown } | undefined;
    } catch {
      return { ok: false, message: "Could not start signed-in pairing." };
    }
    return result?.ok === true
      ? { ok: true }
      : {
          ok: false,
          message:
            typeof result?.message === "string"
              ? result.message
              : "Could not start signed-in pairing.",
        };
  }

  function handleRelayEnd(reason: ScreenShareEndReason) {
    if (host && !relayOfferSent) {
      pendingRelayViewer = undefined;
      el("relay-request").hidden = true;
      button("relay-accept").disabled = false;
      button("relay-decline").disabled = false;
      if (reason === "sharing-disabled" || reason === "relay-closed") {
        relayStatus(endReasonText(reason));
        stop();
      } else {
        relayStatus("Viewer left. Waiting for another signed-in viewer.");
      }
      return;
    }
    relayStatus(endReasonText(reason));
    stop();
  }

  async function acceptRelayOffer(sdp: string) {
    try {
      await pc.setRemoteDescription({ type: "offer", sdp });
      status("Connecting…");
      const answer = await localDescription();
      if (isOwnScreenOffer(sdp, answer.sdp)) {
        relayActive = false;
        relaySessionId = undefined;
        void ipc.invoke("share-relay-close").catch(() => undefined);
        relayStatus(OWN_SCREEN);
        status("Not connected");
        return;
      }
      await sendRelaySignal({ type: "answer", sdp: answer.sdp ?? "" });
      relayStatus("Answer sent. Connecting…");
    } catch {
      failRelay("Could not accept the host offer.");
    }
  }

  async function acceptRelayAnswer(sdp: string) {
    try {
      await pc.setRemoteDescription({ type: "answer", sdp });
      status("Connecting…");
      relayStatus("Connecting…");
    } catch {
      failRelay("Could not accept the viewer answer.");
    }
  }

  function handleRelayDelivery(raw: unknown) {
    if (!raw || typeof raw !== "object" || !("signal" in raw) || !("fromSession" in raw)) return;
    const delivery = raw as ScreenShareDelivery;
    if (!relayActive) return;
    const signal = delivery.signal;
    if (
      delivery.fromSession !== "relay" &&
      (signal.type === "ready" ||
        (signal.type === "end" &&
          (signal.reason === "sharing-disabled" ||
            signal.reason === "relay-closed" ||
            signal.reason === "viewer-disconnected" ||
            signal.reason === "host-stopped")))
    )
      return;
    if (signal.type === "ready") {
      relayReady = true;
      if (host) {
        relayStatus("Waiting for a signed-in viewer to ask to view.");
        return;
      }
      if (relayJoinSent || relayViewerName === undefined) return;
      relayJoinSent = true;
      void sendRelaySignal({ type: "join", viewerName: relayViewerName }).catch(() =>
        failRelay("Could not ask the host to view."),
      );
      return;
    }
    if (host) {
      if (signal.type === "join") {
        if (pendingRelayViewer !== undefined || relayOfferSent) return;
        const name = signal.viewerName.trim();
        if (!name) return;
        pendingRelayViewer = { name, fromSession: delivery.fromSession };
        el("relay-request").hidden = false;
        button("relay-accept").disabled = false;
        button("relay-decline").disabled = false;
        relayStatus(
          name +
            " (" +
            delivery.fromSession +
            ") asks to view. Nothing is shared until you accept and pick a source.",
        );
      } else if (signal.type === "answer") {
        if (pendingRelayViewer === undefined || !relayOfferSent) return;
        void acceptRelayAnswer(signal.sdp);
      } else if (signal.type === "end") {
        handleRelayEnd(signal.reason);
      }
      return;
    }
    if (signal.type === "offer") {
      if (relayAnswering) return;
      relayAnswering = true;
      void acceptRelayOffer(signal.sdp);
    } else if (signal.type === "end") {
      handleRelayEnd(signal.reason);
    }
  }

  ipc.on("share-relay-delivery", (_event: unknown, raw: unknown) => {
    handleRelayDelivery(raw);
  });
  ipc.on("share-relay-closed", (_event: unknown, raw: unknown) => {
    if (pairingMode !== "relay") return;
    const message =
      typeof raw === "string" && raw.trim().length > 0 ? raw : "The connection to p0code closed.";
    if (!relayReady) {
      resetRelayStart(message);
      return;
    }
    relayActive = false;
    relayStatus(message);
    status("Signed-in pairing ended");
    stop();
  });

  button("stop").onclick = stop;
  window.addEventListener("pagehide", stop);
  ipc.on("share-revoked", () => {
    if (stopped) return;
    hostControl = false;
    button("grant").disabled = false;
    el("notice").textContent = "Control ended. Grant control again to allow requests.";
    revokeAgent("The host ended control.");
    if (channel.readyState === "open") {
      channel.send(JSON.stringify({ ok: false, message: "The host ended control." }));
    }
  });
  ipc.on("share-agent-revoked", (_event: unknown, message: unknown) => {
    if (stopped && agentGrant === undefined && pendingAgentStep === undefined) return;
    const binding = agentGrant;
    agentGrant = undefined;
    const pending = pendingAgentStep;
    pendingAgentStep = undefined;
    if (pending) {
      cancelHostStep();
      ipc.send("share-agent-step-result", {
        requestId: pending,
        ok: false,
        message: typeof message === "string" ? message : "Shared computer access ended.",
      });
    }
    if (binding === undefined) return;
    agentNotice(
      typeof message === "string" && message.trim() ? message : "Shared computer access ended.",
    );
    refreshAgent();
  });
  ipc.on("share-agent-cancel", (_event: unknown, raw: unknown) => {
    const requestId =
      raw && typeof raw === "object" && "requestId" in raw && typeof raw.requestId === "string"
        ? raw.requestId
        : undefined;
    if (requestId === undefined || requestId !== pendingAgentStep) return;
    pendingAgentStep = undefined;
    cancelHostStep();
  });
  ipc.on("share-agent-step", (_event: unknown, raw: unknown) => {
    const requestId =
      raw && typeof raw === "object" && "requestId" in raw && typeof raw.requestId === "string"
        ? raw.requestId
        : undefined;
    const step =
      raw && typeof raw === "object" && "step" in raw
        ? remoteInput(JSON.stringify(raw.step))
        : undefined;
    if (requestId === undefined) return;
    if (
      step === undefined ||
      pendingAgentStep !== undefined ||
      manualPending ||
      stopped ||
      channel.readyState !== "open" ||
      agentGrant === undefined ||
      !hostControl
    ) {
      ipc.send("share-agent-step-result", {
        requestId,
        ok: false,
        message: "Shared computer is not ready.",
      });
      return;
    }
    pendingAgentStep = requestId;
    try {
      channel.send(JSON.stringify(step));
    } catch {
      pendingAgentStep = undefined;
      ipc.send("share-agent-step-result", {
        requestId,
        ok: false,
        message: "Could not send the step to the host.",
      });
      stop();
    }
  });
  button("agentAllow").onclick = async () => {
    const threadId = agentThread.value;
    if (
      !threadId ||
      agentGrant !== undefined ||
      !hostControl ||
      stopped ||
      channel.readyState !== "open"
    )
      return;
    const grantId = crypto.randomUUID();
    button("agentAllow").disabled = true;
    try {
      const result: unknown = await ipc.invoke("share-agent-grant", {
        threadId,
        peerId,
        sessionId,
        grantId,
      });
      if (stopped) return;
      const ok =
        result !== null && typeof result === "object" && "ok" in result && result.ok === true;
      const message =
        result !== null &&
        typeof result === "object" &&
        "message" in result &&
        typeof result.message === "string"
          ? result.message
          : undefined;
      if (ok && !hostControl) {
        ipc.send("share-agent-revoke", { peerId, sessionId, grantId });
        return;
      }
      if (ok) {
        agentGrant = { peerId, sessionId, grantId };
        agentNotice(message || "The thread may request steps. The host approves each step.");
      } else {
        agentNotice(message || "Could not allow that agent thread.");
      }
      refreshAgent();
    } catch {
      stop();
    }
  };
  button("agentStop").onclick = () => revokeAgent("Agent access stopped.");
  agentThread.onchange = () => {
    refreshAgent();
  };
  async function loadAgentThreads() {
    el("agent").hidden = false;
    agentNotice("Waiting for the host to grant control before allowing a local agent.");
    try {
      const result: unknown = await ipc.invoke("share-agent-threads");
      const threads =
        result !== null &&
        typeof result === "object" &&
        "threads" in result &&
        Array.isArray(result.threads)
          ? result.threads
          : [];
      agentThread.length = 1;
      for (const item of threads) {
        if (
          item !== null &&
          typeof item === "object" &&
          "threadId" in item &&
          typeof item.threadId === "string" &&
          "title" in item &&
          typeof item.title === "string"
        ) {
          agentThread.add(new Option(item.title, item.threadId));
        }
      }
      if (agentThread.length === 1) {
        agentNotice("No local full-access/default agent threads are available.");
      } else if (!hostControl) {
        agentNotice("Waiting for the host to grant control before allowing a local agent.");
      } else {
        agentNotice("Choose a local full-access thread for agent control.");
      }
    } catch {
      agentNotice("Could not list local agent threads.");
    }
    refreshAgent();
  }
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
        if (remoteCancel(data)) {
          if (processing) {
            try {
              await ipc.invoke("share-cancel");
            } catch {
              stop();
            }
          }
          return;
        }
        if (processing || !remoteInput(data)) return stop();
        processing = true;
        try {
          reply(await ipc.invoke("share-request", data));
        } finally {
          processing = false;
        }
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
        const ok = result.ok === true;
        el("result").textContent = result.message;
        form.hidden = !ok;
        button("send").disabled = false;
        manualPending = false;
        hostControl = ok;
        const pending = pendingAgentStep;
        pendingAgentStep = undefined;
        if (pending !== undefined) {
          ipc.send("share-agent-step-result", {
            requestId: pending,
            ok,
            message: result.message.slice(0, 65_535),
          });
        }
        if (!ok) {
          revokeAgent("The host ended control.");
        } else {
          if (agentGrant === undefined && agentThread.length > 1) {
            agentNotice("Choose a local full-access thread for agent control.");
          }
          refreshAgent();
        }
      }
    } catch {
      stop();
    }
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    if (manualPending || pendingAgentStep !== undefined) return;
    const action = field("action").value;
    if (action !== "snapshot" && !/^c[1-9]\d{0,15}$/.test(field("ref").value)) {
      field("ref").focus();
      return;
    }
    button("send").disabled = true;
    manualPending = true;
    try {
      channel.send(
        JSON.stringify({
          action,
          ...(action === "snapshot" ? {} : { ref: field("ref").value }),
          ...(action === "fill" ? { text: field("text").value } : {}),
        }),
      );
    } catch {
      manualPending = false;
      stop();
    }
  };
  channel.onopen = async () => {
    clearTimeout(timer);
    el("pair").hidden = true;
    if (!host) {
      status("Connected · Waiting for video");
      el("viewer").hidden = false;
      document.querySelector("video")!.onplaying = () =>
        status("Viewing · Closes 10 min after opening");
      void loadAgentThreads();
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
  async function localDescription() {
    await pc.setLocalDescription();
    if (pc.iceGatheringState !== "complete")
      await new Promise<void>((resolve) => {
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") resolve();
        };
      });
    if (!pc.localDescription) throw new Error("No local description.");
    return pc.localDescription;
  }
  async function publish(offer?: string) {
    const description = await localDescription();
    if (offer !== undefined && isOwnScreenOffer(offer, description.sdp)) {
      status(OWN_SCREEN);
      return;
    }
    field("out").value = JSON.stringify(description);
    el("outbox").hidden = false;
    field("out").select();
    el("inbox").hidden = !host;
    status(host ? "Offer ready · Paste viewer answer" : "Answer ready · Send to host");
  }
  function choose(isHost: boolean) {
    host = isHost;
    pairingMode = "manual";
    lockPairingChoices();
    el("signedin").hidden = true;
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
      if (!host) await publish(code.sdp);
    } catch {
      status("Invalid code · Stop and pair again");
    }
  };
  button("relay-host").onclick = async () => {
    if (pairingMode !== null) return;
    pairingMode = "relay";
    lockPairingChoices();
    relayStatus("Starting signed-in pairing…");
    let issued:
      | {
          readonly ok?: unknown;
          readonly code?: unknown;
          readonly sessionId?: unknown;
          readonly environmentId?: unknown;
          readonly message?: unknown;
        }
      | undefined;
    try {
      issued = (await ipc.invoke("share-relay-host")) as typeof issued;
    } catch {
      resetRelayStart("Could not start signed-in pairing.");
      return;
    }
    if (stopped || pairingMode !== "relay") return;
    if (
      issued?.ok !== true ||
      typeof issued.code !== "string" ||
      typeof issued.sessionId !== "string" ||
      typeof issued.environmentId !== "string"
    ) {
      resetRelayStart(
        typeof issued?.message === "string" ? issued.message : "Could not start signed-in pairing.",
      );
      return;
    }
    host = true;
    relaySessionId = issued.sessionId;
    relayActive = true;
    relayReady = false;
    el("relay-outbox").hidden = false;
    field("relay-code").value = issued.code;
    el("relay-join-box").hidden = true;
    if (stopped) return;
    const result = await subscribeRelay(
      issued.sessionId,
      "host",
      issued.environmentId as EnvironmentId,
    );
    if (stopped) return;
    if (!result.ok) {
      resetRelayStart(result.message);
      return;
    }
    field("relay-code").select();
    relayStatus(
      "Share this code with the viewer. You approve each viewer before any video is sent.",
    );
  };
  button("relay-accept").onclick = () => {
    if (pairingMode !== "relay" || !host || pendingRelayViewer === undefined || relayOfferSent)
      return;
    button("relay-accept").disabled = true;
    button("relay-decline").disabled = true;
    el("relay-request").hidden = true;
    relayOfferSent = true;
    relayStatus("Starting video connection…");
    pc.addTransceiver("video", { direction: "sendonly" });
    void (async () => {
      try {
        const offer = await localDescription();
        await sendRelaySignal({ type: "offer", sdp: offer.sdp ?? "" });
        relayStatus("Offer sent. Waiting for the viewer answer.");
      } catch {
        failRelay("Could not send the offer.");
      }
    })();
  };
  button("relay-decline").onclick = () => {
    if (pendingRelayViewer === undefined) return;
    pendingRelayViewer = undefined;
    el("relay-request").hidden = true;
    button("relay-accept").disabled = false;
    button("relay-decline").disabled = false;
    relayStatus("Declined. Waiting for another signed-in viewer.");
    void sendRelaySignal({ type: "end", reason: "host-declined" }).catch(() => undefined);
  };
  button("relay-join").onclick = async () => {
    if (pairingMode !== null) return;
    const parsed = decodeScreenShareCode(field("relay-code-in").value);
    const name = field("relay-name").value.trim().slice(0, 64);
    if (parsed === null) {
      relayStatus("Enter a valid share code.");
      return;
    }
    if (!name) {
      relayStatus("Enter your name so the host knows who is asking.");
      return;
    }
    pairingMode = "relay";
    host = false;
    relaySessionId = parsed.sessionId;
    relayViewerName = name;
    relayActive = true;
    relayReady = false;
    relayJoinSent = false;
    lockPairingChoices();
    el("relay-outbox").hidden = true;
    el("relay-join-box").hidden = true;
    relayStatus("Waiting for the host to accept…");
    const result = await subscribeRelay(parsed.sessionId, "viewer", parsed.environmentId);
    if (stopped) return;
    if (!result.ok) {
      resetRelayStart(result.message);
      return;
    }
  };
});
