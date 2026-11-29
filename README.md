# Disc Player

A minimal Spotify client built around the album art: the cover spins on a CD while the
song plays, and the background takes the colour of the artwork, with a blurred copy of the
cover behind everything.

It uses Spotify's official **Web Playback SDK**, so the browser tab becomes a real Spotify
Connect device ("Disc Player") on your account. **Spotify Premium is required.**

## Setup (about 5 minutes)

1. **Create a Spotify app** at <https://developer.spotify.com/dashboard> → *Create app*.
   - Redirect URI: `http://127.0.0.1:5173/callback` (it must be `127.0.0.1`; Spotify no longer accepts `localhost`)
   - APIs used: tick **Web API** and **Web Playback SDK**
2. Copy the app's **Client ID**:
   ```sh
   cp .env.example .env.local
   # then paste it after VITE_SPOTIFY_CLIENT_ID=
   ```
   No client secret is needed (it uses the PKCE flow).
3. Run it:
   ```sh
   npm install
   npm run dev
   ```
4. Open **http://127.0.0.1:5173**, click *Connect Spotify*, then *Start player*.

Your app is in Development Mode, which is all you need for personal use. It allows up to 5
users, and you are automatically one of them.

## Using it

| Action | How |
|---|---|
| Play / pause | Tap the disc, the play button, or press <kbd>Space</kbd> |
| Previous / next | Buttons, <kbd>←</kbd> / <kbd>→</kbd>, or your keyboard's media keys |
| Seek | Drag the progress bar |
| Shuffle / repeat | Toggles; repeat cycles off → all → one |
| Like | The heart adds or removes the song from Liked Songs |

To pick what to play, use any Spotify app (phone, desktop) and choose **Disc Player** as the
device. Playback controls work from both sides. If playback moves to another device, tap
*Play here* to bring it back.

### CD player view (3D)

The button next to *Log out* switches to an early-2000s round portable CD player, rendered in
real-time 3D with three.js (`src/cdplayer3d.ts`). The app remembers your choice. The 3D code
loads only when you open this view.

- Champagne-metal lid on a glossy teal shell, studio lighting and soft shadows.
- Glossy keys that sink when pressed: ◀◀, ▶▶, and the teal ▶‖. Three MODE domes for shuffle,
  repeat and like glow orange when on.
- An inline remote on a cable, with an LCD showing PLAY/PAUSE, time, SHUF/REP/REP1/♥ and a
  scrolling song · artist · album line.
- When the album changes, the lid hinges open, the old CD slides out, the new one (printed with
  the cover) slides in and the lid closes. Playback waits, with the LCD showing READING,
  until the disc is in and the motor has spun up.
- Synthesized sound effects (Web Audio, `src/sfx.ts`, no audio files): lid latch and snap,
  CD sliding out and in, the click onto the spindle, motor spin-up, and key clicks.
- Hidden HTML buttons mirror the keys, so the view works with a keyboard or screen reader.

- **◀◀ / ▶▶**: tap to skip. Hold to scan through the song 5 s at a time, and release to jump there.
- **◀◀** past the first 3 s restarts the song instead of going back.
- On Android, presses give a short vibration.
- With "reduce motion" turned on, the disc changes without the animation.

In the disc view, a song title too long to fit scrolls through once when the song starts,
then every 12 seconds.

The layout is a single column on phones and narrow windows. On wide screens (desktop, TV)
the disc sits on the left and the song info on the right.

## Install it as an app (PWA)

Open the site and add it to your home screen. You get its own icon and a full-screen window
without the browser bars.

- **Android (Chrome):** menu ⋮ → *Install app* (or *Add to Home screen*).
- **iPhone/iPad (Safari):** Share → *Add to Home Screen*.
- **Desktop (Chrome/Edge):** the install icon at the right of the address bar.

A small service worker (`public/sw.js`) caches only the app's own files, so it opens
instantly. Spotify itself (login, API, player, covers) always uses the network. If login
misbehaves inside the installed app on iPhone, log in once in Safari, then open the app.

### Two ways to play (⋮ menu → *Play music on*)

- **This browser:** the browser itself is a Spotify device (Web Playback SDK). This is the
  default on computers.
- **Spotify app:** Disc Player shows and controls whatever Spotify is playing, usually the
  Spotify app on the same phone. The app then does the playing, so music keeps going in the
  background and the lock screen and notification are Spotify's own. This is the default on
  phones. Disc Player checks what's playing about every 1.5 s while it's open. *Open Spotify*
  launches the app if nothing is playing. Play starts on this phone's Spotify app, not on
  whichever device was last active (a TV box, say). Tap *Playing on …* at the bottom to choose
  another device; the choice is remembered.

The choice is remembered per device.

### Playlists, screen on, full screen

- **Playlists** (the list button in the top bar): a grid of your playlists. Tap one to start it,
  in this browser or in the Spotify app, depending on the mode.
- **Keep screen on** (⋮ menu): stops the phone from dimming or locking while Disc Player is open.
  Uses the Screen Wake Lock API and turns back on when you return to the app.
- **Full screen** (⋮ menu): hides the status and navigation bars. Not offered on iPhone, which
  doesn't allow it for web pages.

### Notification, lock screen and background play (browser mode)

The phone's media notification and lock screen show the song, artist, album and cover, with
play/pause, previous/next, ±10 s and a draggable progress bar.

Spotify's player plays inside its own hidden frame, so on its own the phone attaches the
notification to that frame and may freeze the app in the background. The app therefore plays a
silent, looping audio track (`src/media.ts`) that starts and stops with the music. That way the
app owns the notification and counts as "playing audio", which keeps it alive when you switch
away. iPhones are stricter and may still pause web audio in the background.

## How it works

```
src/
  auth.ts    PKCE login, token storage + auto-refresh
  api.ts     Web API calls: transfer playback, shuffle, repeat, Liked Songs
  color.ts   picks a background colour and an accent colour from the cover
  main.ts    Web Playback SDK, UI state, progress, keyboard and media keys
  style.css  the CD, the spin animation, the blurred background, responsive layout
```

- **Spinning:** 33⅓ RPM. The rotation is a Web Animation, which the browser runs off the main thread, so the disc keeps turning smoothly while Spotify loads the next song. The app only eases its speed: about 0.7 s to spin up when you press play, and about 1.4 s to coast to a stop when you pause. Tweak `RPM`, `SPIN_UP_MS` and `SPIN_DOWN_MS` in `main.ts`.
- **Colours:** the 64 px cover is drawn on a canvas, its pixels are grouped by hue and
  lightness, and the most dominant saturated colour wins. The background colour is kept dark
  enough for white text; the accent is brightened so it stays readable on the background.
  Both fade over about 0.9 s when the song changes.
- **Liked Songs** uses the `/me/library` endpoints that replaced `/me/tracks` in Spotify's
  February 2026 API changes. Songs go in a comma-separated `uris` query parameter. Relinked
  songs (regional copies) are checked under both URIs, and the heart refreshes when you come
  back to the tab.

## Future improvements

- [Bring your own Client ID](https://github.com/sky0matic/disc-player/issues/1), so anyone with
  Premium can use the hosted site without being on the 5-user list.

## Troubleshooting

- **"This browser can't play Spotify"**: the SDK needs DRM (Widevine). Chrome, Edge and
  Firefox all work. On Linux, Chromium builds without Widevine won't, and in Firefox DRM must
  be enabled (Settings → *Play DRM-controlled content*).
- **"INVALID_CLIENT: Invalid redirect URI"**: the redirect URI in the dashboard has to be
  exactly `http://127.0.0.1:5173/callback`, and you have to open the app at `127.0.0.1`,
  not `localhost`.
- **Plain grey background instead of album colours**: the browser refused to let the page
  read the cover's pixels (cross-origin). The console shows a `[color]` warning. Everything
  else still works.
- **Opening it from another machine on your network**: the login needs a secure context, so
  plain `http://192.168.x.x` won't work. Use HTTPS (e.g. a reverse proxy), and add that URL
  as a second redirect URI.

## Hosted on GitHub Pages

Every push to `main` builds the app and publishes it with `.github/workflows/pages.yml` at
`https://<user>.github.io/<repo>/`. Add that exact address, trailing slash included, as a
redirect URI in the Spotify dashboard. The hosted build comes back to the app's own address
because Pages can't serve a `/callback` route. Set the repo variable `SPOTIFY_CLIENT_ID` to use
a different Spotify app.

## Building

```sh
npm run build     # type-check + production build into dist/
npm run preview   # serve dist/ on http://127.0.0.1:5173
```

`dist/` is static. Host it anywhere over HTTPS and add `https://your-host/callback` as a
redirect URI.
