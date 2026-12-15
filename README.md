# OBS Goal & QR Flip Overlay

A self-contained HTML/CSS/JS stream overlay system for **OBS Studio**, with an optional one-click local website launcher (`start-website.bat` / `server.js`) for cross-browser live syncing.

## Files

- **`index.html`** — Public View-Only Website Hub with live goal & preview, top-right **Login Admin** button to unlock edits, active sessions manager, **Logout** / **Logout Everyone (All Devices)**, and copyable OBS URL.
- **`overlay.html`** — Public, transparent 1920×1080-safe OBS Browser Source widget (stays unlocked so OBS works unattended) with a 3D flipping Goal / QR card, count-up + add/loss animations, confetti bursts, and a `GOAL REACHED 🎉` glow state.
- **`admin.html`** — Public View-Only by default (visitors can browse settings & live preview without changing anything); click **Login Admin** in the top-right to unlock all controls, **Overlay ON/OFF**, **Edits ON/OFF**, presets, JSON export/import, active sessions/logout-all, and hotkeys.
- **`server.js`**, **`package.json`**, **`render.yaml`**, & **`start-website.bat`** — Zero-dependency Node.js server (`0.0.0.0:$PORT`, default `3456`) ready for local use or **Render.com** deployment. Relays live edits and commands via Server-Sent Events (SSE) with keepalive heartbeats.

---

## Option A — Deploy to Render.com

1. Push this folder to a **GitHub / GitLab** repository.
2. In **Render.com**:
   - **Blueprint deploy:** Click **New + → Blueprint**, select your repo, and Render will automatically read **`render.yaml`**.
   - **Or Manual Web Service:** Click **New + → Web Service**, select your repo, set:
     - **Runtime:** `Node`
     - **Build Command:** *(leave empty)*
     - **Start Command:** `npm start`
     - **Health Check Path:** `/api/health`
3. Once deployed, you get a live HTTPS site:
   - **Website Hub:** `https://<your-app>.onrender.com/`
   - **Admin Panel (PC or phone):** `https://<your-app>.onrender.com/admin.html`
   - **OBS Browser Source (`1920×1080`):** `https://<your-app>.onrender.com/overlay.html`

> **Public View-Only + Admin Login:** Anyone visiting `index.html` or `admin.html` sees the live stream goal and preview in **View-Only** mode (cannot edit anything). Click **Login Admin** in the top right and sign in (`FF@Mail.com` / `obs_FF`, customizable via `ADMIN_EMAIL` and `ADMIN_PASSWORD` env vars on Render) to unlock editing. Use **Logout Everyone** to immediately kick out all active admin browsers/devices back to View-Only mode.

> **Note:** Render's Free tier uses an ephemeral filesystem (so `overlay-state.json` resets if the service spins down or redeploys). Use **Presets & OBS → Download JSON** in `admin.html` to save a backup of your theme/settings anytime.

---

## Option B — Run Locally as a Website (Chrome/Edge + OBS)

1. Double-click **`start-website.bat`** (or run `node server.js`).
2. Your browser opens **`http://127.0.0.1:3456/`** — click **Open Admin Panel**.
3. In **OBS Studio**, add a **Browser** source with:
   - **URL:** `http://127.0.0.1:3456/overlay.html`
   - **Width:** `1920`
   - **Height:** `1080`
4. Every edit and On/Off toggle in your browser updates the OBS Browser Source live.

## Option C — No Server (OBS Browser Source + OBS Custom Browser Dock)

1. In OBS Studio, add a **Browser** source pointing to `overlay.html` (**Local file**, `1920×1080`).
2. Go to **Docks → Custom Browser Docks…** and add `admin.html`.
3. Because both run inside OBS's built-in browser, they sync live via `BroadcastChannel` and `localStorage` with no server running.

---

## On / Off Controls & Hotkeys

- **Overlay: ON / OFF (`O`)** — Smoothly shows or hides the overlay on stream without losing your goal progress.
- **Edits: ON / OFF (`E`)** — Locks/unlocks the settings tabs during stream so you don't accidentally change styles while keeping `+1`/`+10`/`+100`, `Flip Now`, and `Overlay ON/OFF` clickable.
- **Element Switches (Goal tab)** — Individually toggle **Goal Label**, **Goal Numbers**, **Progress Bar**, **Goal Reached Banner**, **Confetti & Pulse FX**, and **QR Caption Text** on or off.
- **Other Hotkeys:** `+`/`=`/`1` (`+1`), `2` (`+10`), `F` (Flip now), `P` (Auto-Flip ON/OFF), `Shift + R` (Reset current to `0`).
