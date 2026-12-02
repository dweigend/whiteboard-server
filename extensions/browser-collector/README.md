# Whiteboard Collector

Collect web images and visible regions on an open Whiteboard. The extension sends each capture to a board in the same window when possible and keeps you on the source tab.

## Install

1. Open `vivaldi://extensions` in Vivaldi or `chrome://extensions` in Chrome.
2. Enable **Developer mode**, choose **Load unpacked**, and select `extensions/browser-collector` from this repository.
3. Open the collector from the browser toolbar. Enter your server URL, such as `http://127.0.0.1:3000` or `https://whiteboard.example.com`, and choose **Save**. Approve access to the board host, then choose **Open Board** and sign in if prompted.

## Collect images

In Whiteboard, press **Shift+I**, then click the canvas to set the insertion mark. On a source tab, turn on **Board Mode (this window)** and hold an image for 0.3 seconds. Press **1–9** during the hold to send it to a frame. Reference frames come first, then frames are ordered from top to bottom and left to right. Images without a frame go near the insertion mark or into the visible area of the board. Set the maximum image edge in the popup from 120 to 420 px. It defaults to 420 px.

Use **Alt+Drag** to collect a visible region, or choose **Capture Region** in the popup and drag over the page. Press **Escape** to cancel. The image context menu's **Send image to Whiteboard** action and explicit region capture also work with Board Mode off.

| Default shortcut | Action |
| --- | --- |
| Alt+Shift+B | Toggle Board Mode in this window |
| Alt+Shift+W | Switch between the board and the last source tab in this window |
| Alt+Shift+C | Start region capture |

Change shortcuts at `vivaldi://extensions/shortcuts` or `chrome://extensions/shortcuts`. To keep Whiteboard beside your sources in Vivaldi, select the board and source tabs and choose **Tile Tabs**. To use a separate frameless board window, launch Vivaldi with `--app=https://whiteboard.example.com`. Imports can still reach a board in another window.

## Site permissions

Saving the URL grants the extension access to the board host. Imports match the exact configured origin, including its port. Invoking a toolbar, keyboard, or context-menu action temporarily grants access to the source tab. **Allow all websites** enables gestures across HTTP and HTTPS tabs and lets the worker fetch images from other hosts, such as image CDNs. For a tab that requires a fresh capture grant, use the capture shortcut or popup on that tab. Image downloads start without cookies. After a 401 or 403, the collector retries with cookies only for the exact same origin as the source tab and blocks redirects. For authenticated images on another origin, use region capture instead.

Board Mode belongs to the browser window. The violet **ON** badge shows which window has it enabled. The extension keeps its settings in the browser and sends the selected image or crop and its source details to your open Whiteboard. It uses the board tab's existing session.

Whiteboard Collector is part of Whiteboard Server and uses the [MIT License](../../LICENSE).
