# Slack Focus Blocker

A local Manifest V3 extension. It pauses tabs on `app.slack.com` and
`80000hours.slack.com` across Chrome windows in the same profile. Other Slack
sites, the desktop app and API clients keep working.

## Install

1. Open `chrome://extensions` in the profile where you use Slack and enable **Developer mode**.
2. Choose **Load unpacked** and select this `slack-focus-blocker` folder. No build or install command is needed.
3. Pin the extension to see the timer. Check or rebind **Start a 25-minute focus block**
   at `chrome://extensions/shortcuts` if the shortcut is already taken.

After updating the files, return to any Slack links you want to keep before
clicking **Reload** on the extension card. Reloading closes blocked tabs.

## Use

To start a 25-minute block in Chrome, press **Control+Shift+F** (⌃⇧F) on macOS
or **Alt+Shift+S** on other platforms. Pressing it again during a block does
nothing. The popup also offers
15, 25, 45, 60 or custom minutes (1–1440), plus extensions of 10 or 25 minutes.

Existing and new Slack tabs show a timer and keep their original links.
Choose **Take a break** or **End focus block**, stay on the page or popup for
10 seconds, then confirm. From a blocked tab this returns you to that Slack link.
Other blocked tabs offer **Open Slack** once access resumes.

The block clock runs through breaks. The badge shows **BRK** until the last Slack
tab closes or navigates away, then counts down 15 seconds. Reopen Slack in that
window to stay on break. Starting a break from the popup with no Slack tabs gives
you 60 seconds to open one. **Resume focus** restarts blocking immediately.

Signing in on another site counts as leaving Slack. If that takes longer than
15 seconds and no other Slack tab is open, take another break when you return.

## Test

Run `node --test` from this directory with Node 22.12+.
