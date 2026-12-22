// Settings: using Penny on an iPhone, and sharing it with a friend.
import { api } from "../../api.js";
import { status } from "../../state.js";
import { $, esc } from "../../util.js";

// ---------- using Penny on an iPhone (Mac side) ----------
// See app/server/remote.py: off until turned on, only over Meshnet/Tailscale, passcode required.

export async function loadShareCard() {
  $("#share-card").hidden = status.remote;
  if (status.remote) { $("#friend-card").hidden = true; return; }
  const [remote, friend] = await Promise.all([api("/api/remote"), api("/api/share")]);
  renderShare(remote);
  // Only the Mac app can copy itself; running from the code, the build script makes the files.
  $("#friend-card").hidden = !friend.available;
  $("#friend-macs").textContent = `The copy works on ${friend.macs}.`;
}

$("#friend-make").onclick = async () => {
  const msg = $("#friend-msg"), btn = $("#friend-make");
  btn.disabled = true;
  msg.className = "msg"; msg.textContent = "Making and checking the copy…";
  try {
    const r = await api("/api/share", { method: "POST" });
    msg.textContent = `Checked and saved to your Desktop as "${r.name}". Send that file. It has none of your data in it.`;
  } catch (err) {
    msg.className = "msg error"; msg.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
};

function renderShare(s) {
  const addrs = [...new Set([...(s.address ? [s.address] : []), ...s.addresses])];
  $("#share-addresses").innerHTML = addrs.length
    ? addrs.map((a) => `<label class="check"><input type="radio" name="share-addr" value="${esc(a)}"${a === s.address ? " checked" : ""}>
        ${esc(a)}${s.addresses.includes(a) ? "" : ' <span class="muted">(not on this Mac right now)</span>'}</label>`).join("")
    : `<p class="msg">No Meshnet address found. Turn on Meshnet in NordVPN on this Mac, then come back.</p>`;
  $("#share-pass-state").textContent = s.has_passcode ? "A passcode is set. Saving a new one signs every device out." : "";
  $("#share-on").checked = s.enabled;
  $("#share-on").disabled = !(s.address && s.has_passcode);
  $("#share-awake").checked = s.keep_awake;
  $("#share-state").textContent = s.listening ? "On" : s.enabled ? "Waiting" : "Off";
  const msg = $("#share-msg");
  msg.className = s.error ? "msg error" : "msg";
  msg.textContent = s.error || (s.listening ? `Sharing at ${s.url}. ${s.devices} ${s.devices === 1 ? "device" : "devices"} signed in.` : "");
  $("#share-ready").hidden = !s.listening;
  $("#share-signout").hidden = !s.devices;
  if (s.listening) {
    $("#share-url").textContent = s.url;
    fetch("/api/remote/qr").then((r) => r.text()).then((svg) => { $("#share-qr").innerHTML = svg; });
  }
}

async function saveShare(body) {
  try {
    renderShare(await api("/api/remote", { method: "POST", body }));
  } catch (err) {
    $("#share-msg").className = "msg error"; $("#share-msg").textContent = err.message;
    loadShareCard().catch(() => {});
  }
}

// "Show" lets you check what you typed; a saved passcode can't be shown (only a hash is kept).
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-show-pass]");
  if (!btn) return;
  const input = document.getElementById(btn.dataset.showPass);
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  btn.textContent = show ? "Hide" : "Show";
  btn.setAttribute("aria-pressed", show);
  input.focus();
});

$("#share-addresses").onchange = (e) => e.target.name === "share-addr" && saveShare({ address: e.target.value });
$("#share-pass-form").onsubmit = async (e) => {
  e.preventDefault();
  await saveShare({ passcode: $("#share-pass").value });
  $("#share-pass").value = "";
  $("#share-pass").type = "password";  // hidden again once it's saved
  const show = document.querySelector('[data-show-pass="share-pass"]');
  show.textContent = "Show"; show.setAttribute("aria-pressed", false);
};
$("#share-on").onchange = (e) => saveShare({ enabled: e.target.checked });
$("#share-awake").onchange = (e) => saveShare({ keep_awake: e.target.checked });
$("#share-signout").onclick = async () => {
  if (!confirm("Sign out every phone and device? They'll need the passcode again.")) return;
  await api("/api/remote/sign-out-all", { method: "POST" });
  loadShareCard();
};
$("#phone-signout").onclick = async () => {
  await api("/api/logout", { method: "POST" });
  location.replace("/login");
};
