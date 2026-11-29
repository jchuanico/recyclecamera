# RecycleCamera

Brings old D-Link DCS cameras back to life without the mydlink cloud, and works with newer RTSP cameras too. It gives you:

- **Live view** of every camera in one browser page, on your computer or phone.
- **Motion alerts on your phone**, with a snapshot, through the free ntfy app.
- **"Camera offline" alerts** if one loses power or Wi-Fi for over a minute, and a note when it's back.
- **Activity history** with snapshots, kept for 14 days by default.
- A **network scan** that finds D-Link cameras for you.

Everything runs on your own computer. Video never leaves your home network; only alert messages go out
through ntfy. It costs nothing and needs no npm packages.

## What you need

- A computer that stays on at home: a Raspberry Pi 4 or 5, an old laptop, or a desktop PC.
- **Node.js 20 or newer** (https://nodejs.org).
- **ffmpeg**, which motion detection needs. Live view works without it.
  - Raspberry Pi / Ubuntu: `sudo apt install ffmpeg nodejs`
  - Mac: `brew install ffmpeg node`
  - Windows: `winget install Gyan.FFmpeg OpenJS.NodeJS.LTS`

## Start it

```bash
cd recyclecamera
npm start
```

The window prints the dashboard's addresses and a **first-time password**. Open the address (for example
`http://192.168.1.20:8080`) in a browser. Phones on the same Wi-Fi can use it too.

Then:

1. Click **+ Add camera**, then **Find cameras on my network**. Pick your camera, enter its login and click **Connect**.
   The factory login is `admin` with a **blank** password. If a camera was set up years ago and nobody knows the
   password, hold its reset button for about 10 seconds while it's powered on.
2. Open **Settings (⚙)**, then under **Phone notifications** click **New random topic**. Install **ntfy** on your phone,
   tap **+** and subscribe to that same topic. Click **Send a test alert**.
3. Use the **Alerts on / Alerts paused** button to arm the cameras when you leave and pause them when you're home.
   While paused, motion is still recorded in Activity.

Want to try it before the cameras are set up? Run `npm run demo` and sign in with `demo-password`.
It starts three simulated cameras.

## Keep it running

On a Raspberry Pi or other Linux machine, create `/etc/systemd/system/camera-dashboard.service`:

```ini
[Unit]
Description=Camera Dashboard
After=network-online.target

[Service]
WorkingDirectory=/home/pi/recyclecamera
ExecStart=/usr/bin/node server.mjs
Restart=always
User=pi

[Install]
WantedBy=multi-user.target
```

Then run `sudo systemctl enable --now camera-dashboard`.

On Windows, run this once from the `recyclecamera` folder:

```powershell
powershell -ExecutionPolicy Bypass -File windows\make-shortcut.ps1
```

It adds a **Security Cams** desktop shortcut, which starts the dashboard if needed and opens it, and a shortcut in
your Startup folder, which starts the dashboard quietly whenever you sign in to Windows.

So phones can reach the dashboard, allow it through Windows Firewall from your home network only (run in an
administrator PowerShell):

```powershell
New-NetFirewallRule -DisplayName "Camera Dashboard (home network only)" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow -Profile Private -RemoteAddress LocalSubnet
```

## Moving the camera

Pan/tilt models (DCS-5010L, 5020L, 5222L and other DCS-5000 series) get an arrow pad on their tile. In the
full-size view you can also drag the picture to look around, tap a spot to centre on it, or use the arrow keys.

Settings, camera logins and snapshots are stored in `data/`, which only your user account can read.
Options: `PORT` (default 8080), `DATA_DIR`, `HOST`, and `DASHBOARD_PASSWORD` (sets the first password).

## Please read: keeping old cameras safe

These cameras no longer get security updates, and several models have known security holes.

- **Never port-forward them, or this dashboard, through your router.** If you want to check in from outside
  the house, use a VPN such as Tailscale (free) or WireGuard. ntfy alerts reach your phone anywhere without one.
- If your router has a **guest network** or a "block internet access" setting per device, put the cameras on it.
  The dashboard only needs to reach them on your local network.
- Change each camera's password from the factory default (log into the camera's own web page at its IP address).
- Turn off UPnP on the router, so the cameras can't open ports on their own.
- Give each camera a fixed IP address (a "DHCP reservation" in your router), so it doesn't move.

## Which cameras work

Older D-Link DCS models with a local web page: DCS-930L, 931L, 932L, 933L, 942L, 5009L, 5010L, 5020L,
5222L, 2130, 2132L and similar. The dashboard tries the usual D-Link video addresses (`/video/mjpg.cgi`,
`/image/jpeg.cgi`, `/dms?nowprofileid=1`, …) and uses whichever works.

**Newer cameras with RTSP** work too: Reolink, Amcrest/Dahua, Hikvision, TP-Link Tapo, and most cameras or
doorbells that list "RTSP" or "ONVIF" in their specs. Add them the same way (IP address plus the login from the
camera's app). The dashboard checks the usual stream addresses for each brand, preferring the lighter "sub" stream.
If yours isn't found, paste its full address into the IP address box, for example
`rtsp://admin:password@192.168.1.40:554/h264Preview_01_main`. Camera settings → "RTSP stream" lets you switch to
the full-quality stream later.

| Brand | Typical stream address |
|---|---|
| Reolink | `/h264Preview_01_sub` (or `_main`) |
| Amcrest / Dahua | `/cam/realmonitor?channel=1&subtype=1` (`subtype=0` = full quality) |
| Hikvision | `/Streaming/Channels/102` (`101` = full quality) |
| Tapo | `/stream2` (`stream1` = full quality). Create a "camera account" in the Tapo app first and use that login. |

RTSP cameras need ffmpeg (already required for motion alerts). Each RTSP camera keeps ffmpeg busy decoding video,
so on a Raspberry Pi stick to sub streams. Battery cameras and doorbells usually sleep and don't offer RTSP; wired
or PoE models are the reliable choice.

**Won't work:** cloud-only cameras with no local stream: Ring, Nest, Arlo, Blink, most Wyze and eufy models, and
mydlink-only D-Link cameras (DCS-8000LH, 8300LH, 8010LH…). The dashboard says so when you add one.

## Other alert options

Under Settings → Advanced you can use your own ntfy server, or add a **webhook** URL. A Discord channel
webhook works as-is, and Home Assistant or similar can read the JSON (`type`, `camera`, `time`, `snapshotUrl`).

## Tests

`npm test` runs the unit tests and an end-to-end test against simulated D-Link cameras (Basic and Digest login):
live view, motion alerts, pause, and offline / back online.
