// Direct phone ↔ teleprompter link (WebRTC data channel). The server only passes the one-off
// handshake (offer/answer); after that, commands and state go straight between the two
// devices, typically in a few tens of milliseconds on the same Wi-Fi. When a direct link
// cannot be made (some mobile networks), the remote falls back to the server.

export const RTC_CONFIG: RTCConfiguration = {
  iceServers: [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }],
};

// Waits until all network candidates are in the description (or a short timeout), so the
// handshake is a single message each way.
export function gatherIce(pc: RTCPeerConnection, timeoutMs = 2500) {
  return new Promise<void>((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const done = () => { pc.removeEventListener("icegatheringstatechange", check); clearTimeout(timer); resolve(); };
    const check = () => { if (pc.iceGatheringState === "complete") done(); };
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener("icegatheringstatechange", check);
  });
}

export const rtcSupported = () => typeof window !== "undefined" && typeof window.RTCPeerConnection === "function";

export const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join("");
