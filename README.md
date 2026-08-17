# Ping Tool

A Chromium browser extension that runs **real ICMP pings** and subnet scans from a
clean popup UI — with location-organized presets for the sites and devices you
ping most.

![Platform](https://img.shields.io/badge/platform-macOS-000?logo=apple)
![Browsers](https://img.shields.io/badge/browser-Chrome%20%7C%20Brave%20%7C%20Chromium-4285F4?logo=googlechrome&logoColor=white)
![Manifest](https://img.shields.io/badge/Manifest-V3-34A853)
![Helper](https://img.shields.io/badge/helper-Python%203-3776AB?logo=python&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-lightgrey)

> **Why a helper?** Browsers deliberately block extensions from sending ICMP
> (raw sockets). So this project pairs a Manifest V3 extension with a tiny local
> Python helper that shells out to the OS `ping`, connected over Chrome
> [native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging).
> You get true up/down + latency instead of an HTTP-probe approximation.

<!-- Add screenshots here once you have them, e.g.:
![Popup](docs/screenshot.png)
-->

## Features

- **Continuous ping** until you click Stop — streams live and keeps running even
  if you close the popup (it lives in the extension's service worker).
- **Live stats** — packets sent/received, loss %, and last / min / avg / max RTT.
- **Subnet scanning** in CIDR notation (`/24`, `/23`, `/22`, … up to **8192
  hosts**), up to 64 pings in parallel. Responding hosts are listed with latency
  and **hostname** (reverse DNS, when available) as they're found; each row has a
  one-click ping and a **+** to save it as a device preset. **Export CSV** of the
  results.
- **Presets, organized by location:**
  - **Subnets** — a 1–3 octet prefix (`10.30`) or a full CIDR (`10.30.8.0/21`);
    each card has **P** (fill the ping box) and **S** (fill the scan box).
  - **Devices** — a named IP you can **click to ping instantly**.
  - **Locations** group presets (e.g. one per site/VLAN); filter and file presets
    per location.
- **Backup & restore** — export/import all presets and locations as timestamped
  JSON, with an optional overdue-backup reminder.
- **In-app helper log** viewer for quick diagnostics.
- **Local & private** — no servers, no analytics; the only network traffic is the
  pings you trigger.

## Requirements

- macOS
- A Chromium browser: **Google Chrome**, **Brave**, or **Chromium**
- **Python 3** (preinstalled on macOS via the Command Line Tools; verify with
  `python3 --version`)

## Installation

### 1. Get the code

```bash
git clone <your-repo-url> ping-tool
cd ping-tool
```

### 2. Load the extension

1. Open `chrome://extensions` (or `brave://extensions`).
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select the **`extension/`** folder.
4. Copy the extension's **ID** shown on its card.

### 3. Register the native helper

The installer copies the helper to `~/Library/Application Support/PingToolHelper/`
and registers it for Chrome, Brave, and Chromium.

```bash
cd native-host
./install.sh <EXTENSION_ID>
```

> **Note:** the helper must live outside `~/Documents`, `~/Desktop`, and
> `~/Downloads` — macOS privacy protection (TCC) blocks browsers from launching
> executables there, which shows up as *"Native host has exited."* The installer
> handles this by copying the helper into `~/Library/Application Support`.

### 4. Open it

Click the **Ping Tool** toolbar icon. The badge in the popup should read
**helper: ready**.

> If you reload the unpacked extension and its **ID changes**, just re-run
> `./install.sh <NEW_ID>`. If you edit `native-host/ping_host.py`, re-run the
> installer to push the change to the live copy.

## Usage

**Ping** — Type an IP (or use a preset), click **Start**. Output streams with a
live stats row; **Stop** ends it. The **+** button saves the current IP as a
device preset.

**Subnet scan** — Enter a CIDR (or fill it from a subnet preset's **S** button),
set a per-host timeout, and click **Scan**. Responding hosts appear with latency
and a one-click **ping**. **Export CSV** saves the results; **+** saves the CIDR
as a subnet preset.

**Presets & locations** (right-hand panel):
- Pick a **Location** from the dropdown to filter the cards; the ⚙ gear manages
  locations (add / rename / delete).
- **Subnets tab** — **P** fills the ping box with the prefix (you type the
  remaining octets); **S** fills the scan box with the exact subnet.
- **Devices tab** — click a card to ping that device immediately.
- Hover any card to see its address; the pencil edits, **✕** deletes (with a
  confirm).

**Backup** (⚙ gear → Backup & Restore):
- **Export all…** downloads `ping-tool-presets-YYYY-MM-DD_HHMM.json`.
- **Import…** restores it — on an empty install it loads as-is; otherwise it asks
  whether to **replace** or **merge** (merge keeps yours, adds the imported ones,
  and skips exact duplicates).
- **Remind me** (Off / Weekly / Every 2 weeks / Monthly / custom days) shows a
  banner when a backup is overdue; exporting resets the timer.

## How it works

```
┌─────────────────────┐   native messaging    ┌──────────────────────┐
│  Extension           │  (stdin/stdout JSON)  │  ping_host.py         │
│  popup ⇄ service     │◄─────────────────────►│  (Python helper)      │
│  worker              │                       │  runs /sbin/ping      │
└─────────────────────┘                        └──────────────────────┘
```

- The **service worker** ([`background.js`](extension/background.js)) owns the
  native-messaging connection and all ping/scan state, so a ping survives the
  popup closing.
- The **helper** ([`ping_host.py`](native-host/ping_host.py)) validates input,
  runs the real `ping`, streams results back, and scans subnets concurrently.
- Presets/locations live in `chrome.storage.local`; nothing leaves your machine.

## Project structure

```
.
├── extension/            # the browser extension (load unpacked)
│   ├── manifest.json
│   ├── background.js     # service worker: native messaging + state
│   ├── popup.html/.css/.js
│   └── icons/
├── native-host/          # the local ping helper
│   ├── ping_host.py      # native-messaging host (runs `ping`)
│   ├── install.sh        # copies + registers the helper
│   └── uninstall.sh
└── README.md
```

## Troubleshooting

- **Badge says "helper: error" / "Native host has exited"** — re-run
  `./install.sh <EXTENSION_ID>` with the current extension ID. Check the
  in-app **Log** button or `~/Library/Logs/PingToolHelper.log`.
- **`python3` not found** — install the Command Line Tools: `xcode-select --install`.
- **First ping is slow / prompts** — macOS may ask permission the first time the
  helper runs `ping`.
- **Scan seems slow** — larger per-host timeouts catch sluggish devices but take
  longer; a `/24` at the default timeout finishes in a few seconds.

## Uninstall

```bash
cd native-host
./uninstall.sh          # removes the helper + its registrations + log
```

Then remove the extension from `chrome://extensions`.

## License

Released under the MIT License.
