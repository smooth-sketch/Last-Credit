# LAST CREDIT — deploy guide

Everything you need to put the game on the internet. The whole game is **one file**:
`index.html` (652 KB). No build step, no dependencies, no server required. Art, code, fonts and
styles are all inside that one file.

```
last-credit-site/
├── index.html      ← THE GAME. This is the only file that must be served.
├── firebase.json   ← only used if you pick Firebase Hosting
├── vercel.json     ← only used if you pick Vercel
├── GAME.md         ← the design blueprint (not linked from the site, safe to keep)
├── .gitignore
└── README.md       ← this file
```

Pick **one** host. Vercel is the shortest path. Firebase works the same way. Oracle Cloud is only
worth it if you also want a place to run a real server later.

---

## Option 1 — GitHub + Vercel (recommended, ~4 minutes)

### 1. Make the repo

Install git if you don't have it, then in this folder:

```bash
cd path/to/last-credit-site
git init
git add .
git commit -m "LAST CREDIT"
git branch -M main
```

Create an empty repo on GitHub called `last-credit` (no README, no .gitignore), then:

```bash
git remote add origin https://github.com/YOUR-USERNAME/last-credit.git
git push -u origin main
```

### 2. Deploy on Vercel

1. Go to <https://vercel.com> → **Add New… → Project**.
2. **Import Git Repository** → pick `last-credit` → **Import**.
3. On the configure screen change **nothing**:
   - Framework Preset: **Other**
   - Build Command: **empty**
   - Output Directory: **empty** (leave the default)
   - Root Directory: **./**
4. **Deploy**. Takes about 20 seconds.
5. You get `https://last-credit-xxxx.vercel.app`. Open it on your phone. Done.

Every `git push` to `main` redeploys automatically.

**If Vercel ever complains it can't find an output directory:** go to
Project → Settings → Build & Development → Framework Preset = **Other**, Build Command = empty,
Output Directory = `.` and hit Redeploy.

---

## Option 2 — GitHub + Firebase Hosting (~6 minutes)

Same repo as above (push it the same way), then locally:

```bash
npm install -g firebase-tools
firebase login
cd path/to/last-credit-site
firebase init hosting
```

Answer the prompts exactly:

| Prompt | Answer |
|---|---|
| Please select an option | **Use an existing project** (create one at <https://console.firebase.google.com> first) |
| What do you want to use as your public directory? | **.** (a single dot) |
| Configure as a single-page app (rewrite all urls to /index.html)? | **No** |
| Set up automatic builds with GitHub? | **No** |
| Overwrite firebase.json? | **No** — I already included the right one |

`firebase init` will ask about the dot directory; if it refuses, answer `public` and then move
`index.html` into the new `public/` folder instead. Either layout deploys fine.

Then:

```bash
firebase deploy --only hosting
```

You get `https://YOUR-PROJECT.web.app` and `https://YOUR-PROJECT.firebaseapp.com`.

---

## Option 3 — Oracle Cloud (only if you want a server around for later)

You do **not** need this to host the game. A single static file on a VM is the most expensive way
to serve it. Do it only if you want a box that can later run the multiplayer server and the Discord
bot. Free-tier ARM (Ampere) instance is plenty.

```bash
# on the VM (Ubuntu image)
sudo apt update && sudo apt install -y nginx
sudo mkdir -p /var/www/last-credit
# copy index.html up from your machine:
#   scp -i ~/.ssh/your-key index.html ubuntu@YOUR-VM-IP:/tmp/
sudo cp /tmp/index.html /var/www/last-credit/index.html
```

Nginx site config — `/etc/nginx/sites-available/last-credit`:

```nginx
server {
    listen 80;
    server_name YOUR-VM-IP-OR-DOMAIN;
    root /var/www/last-credit;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    # the game is one 652 KB file; serve it compressed
    gzip on;
    gzip_types text/html;
    gzip_min_length 1000;
}
```

```bash
sudo ln -s /etc/nginx/sites-available/last-credit /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

**Two things will block you on Oracle specifically** — both are easy to forget:

1. **VCN firewall.** Console → Networking → Virtual Cloud Networks → your VCN → Security Lists →
   default → **Add Ingress Rule**: Source `0.0.0.0/0`, IP Protocol `TCP`, Destination Port `80`
   (add `443` too if you set up HTTPS).
2. **The VM's own iptables** (Oracle's Ubuntu images ship with rules that survive reboots):

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo netfilter-persistent save
```

HTTPS later:

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d yourdomain.com
```

---

## Custom domain

- **Vercel:** Project → Settings → Domains → add `play.yourdomain.com`, then add the CNAME Vercel
  shows you at your registrar. Automatic HTTPS.
- **Firebase:** `firebase hosting:sites` … or Console → Hosting → **Add custom domain**, then add
  the TXT + A records it lists. Automatic HTTPS.
- **Oracle:** point an A record at the VM IP and run `certbot`.

---

## After you deploy — 60-second test

1. Open the URL on your phone, **in landscape**. A "turn the device sideways" screen is normal in
   portrait; tap **Play anyway** only if you want to look at it in portrait.
2. Tap **Start game** → **Make a room** → the seat grid fills → **Begin**.
3. Left thumb pushes the joystick → you walk. Right thumb drags → you look.
4. Walk into a bed or a crate stack → you stop.
5. Tap **WORK** next to a bench → credits go up.
6. Open the site on your laptop and check mouse-look (click once to capture the mouse), `WASD`,
   `E` work, `C` chat, `Esc` close.
7. The **Read rules** screen and the in-game manual should both be readable.

If the 3D view is missing but the menus work, that device refused a WebGL context — the game says so
on screen and still lets you walk the flow. Try a different browser; Chrome or Safari current
versions are fine.

---

## The one thing hosting does **not** give you

**Rooms are stored in the browser, not on a server.** So the room browser only shows rooms made on
*that device*. Two phones on the same link will **not** see each other's rooms, and cannot join each
other's match. The game plays fully offline against bots.

That is a deliberate build decision, not a bug — there is no backend in this bundle. Real
cross-device rooms need a small server (WebSocket room registry + match state), which is the next
piece of work, and Oracle's free VM is the right place for it. Everything else — the map, the
mechanics, the art, the rooms flow, the calls, the money, the killing — is done and playable now.

---

## Updating the game later

```bash
# after any rebuild, the ship file is last-credit/docs/last-credit.html
cp docs/last-credit.html ../last-credit-site/index.html
cd ../last-credit-site
git add index.html && git commit -m "update" && git push
```

Vercel and Firebase (with GitHub integration) both redeploy on push. For Oracle, re-run the `scp` +
`sudo cp` lines.

---

## Controls, for the record

| | Keyboard / mouse | Phone |
|---|---|---|
| Move | `W A S D` (relative to where you look) | left thumb joystick |
| Look | mouse (click once to capture) | drag right side of the screen |
| Work a bench | `E` | **WORK** button |
| Mark (Imposter) | `K` | **KILL** button |
| Transfer credits | `T` | **₡** button |
| Radar (Mint) | `R` | **RADAR** button |
| Emergency meeting | `M` | **MEETING** button |
| Chat | `C` | **⌨** button |
| Close any panel | `Esc` | tap outside |
