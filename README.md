# AndroGame

Desktop platform for low-latency Android gaming over USB using **scrcpy**, **Next.js 16**, **Shadcn UI**, and **Electron (Nextron)**.

## Features (MVP)

- USB device discovery via ADB (`@yume-chan/adb`)
- 1080p / 90 FPS / H.264 scrcpy stream
- WebCodecs hardware decode (RTX-friendly)
- Direct touch injection via scrcpy control channel
- Keymapping: WASD virtual joystick + tap zones
- Profile persistence in `localStorage`

## Requirements

- Windows 11
- Node.js 20+
- Android phone with USB debugging (+ Security Settings on OnePlus/Oppo)
- `adb` in PATH **or** bundled in `resources/platform-tools/`

## Setup

```powershell
git clone https://github.com/Makmillerme/androgame.git
cd androgame
npm install
```

`postinstall` downloads `scrcpy-server.jar` into `resources/`.

Put Android `platform-tools` (at least `adb.exe`) on your `PATH`, or extract them into `resources/platform-tools/` (that folder is gitignored because of binary size).

## Development

```powershell
npm run dev
```

Opens Electron with the Next.js UI. Connect phone via USB, authorize debugging, click **Connect**.

## Build

```powershell
npm run build
```

Produces `dist/win-unpacked/AndroGame.exe`.

## Architecture

```
Electron Main  →  ADB + scrcpy session  →  MessagePort video  →  WebCodecs canvas
                →  IPC touch/keymap      →  scrcpy inject
Next.js UI     →  Device list / Session / Keymap overlay
```

## Keymap defaults

| Key | Action |
|-----|--------|
| WASD | Virtual joystick (left side) |
| E | Tap action zone |
| Q | Tap action zone |

Profiles are saved per device serial in `localStorage`.
