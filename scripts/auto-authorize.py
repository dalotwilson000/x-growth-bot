"""Automatic X OAuth 2.0 re-authorization.

Why this exists
---------------
The X consent page fails with "Something went wrong" whenever the callback URI
is not registered (or the callback host is unreachable). We solved that by
registering a PERMANENT loopback callback (http://127.0.0.1:8767/callback) and
by pointing the local listener at it, so the flow no longer depends on a
rotating tunnel hostname.

This script drives the whole flow without human interaction:

  1. starts the local OAuth listener (scripts/x-oauth.mjs) on 127.0.0.1:8767
  2. opens the authorize URL in the dedicated CloakBrowser profile, which
     already holds the logged-in @thompsonlaid session
  3. ticks the "I trust this app" box and clicks "Authorize app"
  4. waits for the listener to exchange the code and write fresh tokens

Usage:  python3 scripts/auto-authorize.py
"""

import asyncio
import os
import re
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CHROME = Path.home() / ".agent-reach/cloak-binaries/chromium-145.0.7632.109.2/Chromium.app/Contents/MacOS/Chromium"
PROFILE = Path.home() / ".agent-reach/browser/profile"
OAUTH_LOG = ROOT / "logs" / "oauth.log"
PID_FILE = ROOT / "data" / "x-oauth.pid"


def start_listener():
    """Start the OAuth listener if it is not already running."""
    result = subprocess.run(
        ["lsof", "-nP", "-iTCP:8767", "-sTCP:LISTEN"], capture_output=True, text=True
    )
    if "node" in result.stdout:
        print("[oauth] listener already running on 8767")
        return
    PID_FILE.parent.mkdir(parents=True, exist_ok=True)
    log = open(OAUTH_LOG, "w")
    proc = subprocess.Popen(
        ["npm", "run", "oauth"], cwd=ROOT, stdout=log, stderr=subprocess.STDOUT
    )
    PID_FILE.write_text(str(proc.pid))
    for _ in range(40):
        time.sleep(0.5)
        if "node" in subprocess.run(
            ["lsof", "-nP", "-iTCP:8767", "-sTCP:LISTEN"], capture_output=True, text=True
        ).stdout:
            print("[oauth] listener started")
            break
    else:
        raise SystemExit("[oauth] listener failed to start; see logs/oauth.log")


def authorize_url():
    """Read the authorize URL the listener printed."""
    for _ in range(40):
        time.sleep(0.5)
        text = OAUTH_LOG.read_text(errors="ignore")
        match = re.search(r"https://x\.com/i/oauth2/authorize\?\S+", text)
        if match:
            return match.group(0)
    raise SystemExit("[oauth] authorize URL not found in logs/oauth.log")


async def consent(url):
    from playwright.async_api import async_playwright

    async with async_playwright() as p:
        browser = await p.chromium.launch_persistent_context(
            user_data_dir=str(PROFILE),
            headless=True,
            executable_path=str(CHROME),
            args=["--disable-blink-features=AutomationControlled"],
        )
        try:
            page = await browser.new_page()
            await page.goto(url, wait_until="domcontentloaded", timeout=45000)
            await page.wait_for_timeout(6000)
            body = await page.evaluate("document.body.innerText")

            if "Something went wrong" in body:
                print("[oauth] ERROR: X rejected the authorize request")
                print("[oauth] Check that the callback URI below is registered:")
                print("[oauth]   http://127.0.0.1:8767/callback")
                return False

            if "Authorize app" not in body:
                print("[oauth] ERROR: consent screen not found")
                print(body[:400])
                return False

            # Sensitive-permission apps require the trust box before Authorize
            # becomes clickable.
            try:
                await page.get_by_text("I trust this app", exact=False).first.click(timeout=6000)
                print("[oauth] ticked trust box")
                await page.wait_for_timeout(1200)
            except Exception:
                pass

            try:
                await page.get_by_role("button", name="Authorize app").click(timeout=10000, force=True)
            except Exception:
                await page.get_by_text("Authorize app", exact=True).first.click(timeout=10000, force=True)
            print("[oauth] clicked Authorize app")

            await page.wait_for_timeout(9000)
            final = await page.evaluate("document.body.innerText")
            if "connected" in final.lower() or "Success" in final:
                print("[oauth] consent granted")
                return True
            # The listener tears itself down right after answering, so Chrome
            # can render "connection refused" even though the token exchange
            # already succeeded. Trust the server log, not the browser page.
            if "refused to connect" in final.lower():
                print("[oauth] browser raced the listener shutdown; verifying via server log")
                for _ in range(20):
                    await asyncio.sleep(0.5)
                    if "Authorization complete" in OAUTH_LOG.read_text(errors="ignore"):
                        print("[oauth] consent granted (confirmed in server log)")
                        return True
            print("[oauth] unexpected final page:", final[:200])
            return False
        finally:
            await browser.close()


def main():
    start_listener()
    url = authorize_url()
    print(f"[oauth] authorize URL ready ({len(url)} chars)")
    ok = asyncio.run(consent(url))
    if not ok:
        raise SystemExit(1)

    for _ in range(40):
        time.sleep(0.5)
        if "Authorization complete" in OAUTH_LOG.read_text(errors="ignore"):
            print("[oauth] tokens saved locally")
            break
    subprocess.run(["npm", "run", "x-status"], cwd=ROOT)


if __name__ == "__main__":
    main()
