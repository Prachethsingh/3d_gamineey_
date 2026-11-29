# Living Portrait

A browser-based black-and-white portrait renderer that isolates the face, removes the background, and animates a top-down pixel/ASCII reveal with interactive cursor physics.

**Live Demo:** https://2dtalegamine.netlify.app/

## Project Files

- `index.html` — Page structure, control panel, and CDN scripts (TensorFlow.js, BlazeFace, MediaPipe Selfie Segmentation)
- `styles.css` — Dark `#000000` stage styling, glass control panel, and CRT scanline/vignette overlays
- `app.js` — Face detection/segmentation, foreground auto-exposure, Sobel edge-tracing, and 2D canvas renderer (`box`, `ascii`, and `dot` modes)

## How to Run Manually

Open a terminal in the project folder (`3d Her`) and start any static HTTP server:

### Option 1: Python (recommended)

```bash
python -m http.server 8080
```

Then open **http://localhost:8080** in your browser.

### Option 2: Node.js

```bash
npx serve -l 8080 .
```

Then open **http://localhost:8080** in your browser.

### Option 3: VS Code Live Server

Open the folder in VS Code and click **Go Live** (or open `index.html` with Live Server).

> **Note:** An internet connection is required on first load for the BlazeFace and MediaPipe Selfie Segmentation CDN models. If offline, the app falls back to rendering the full uploaded photo.

## Usage & Controls

- **Upload a photo:** Click **upload a photo** / **load photo**, drag and drop an image file (or image URL) anywhere onto the page, or paste (`Ctrl+V`) an image/URL from your clipboard.
- **Pixel style (`box` | `ascii` | `dot`):** Switch live between spaced square pixels, monochrome ASCII glyphs, and circular halftone dots.
- **Sliders:**
  - `columns` (`60–240`) — Grid resolution across the portrait
  - `smooth` (`0–4`) — Surface normal shading strength
  - `size` (`0.30×–2.00×`) — Portrait scale (also controlled via mouse scroll wheel)
- **Toggles:**
  - `face only` — Isolates the face/head and removes the background (on by default)
  - `auto-zoom` — Smooth intro zoom-in and gentle breathing animation (on by default)
- **Actions:** `save` exports the current frame as a PNG (with scanlines and vignette baked in), `reset` restores default settings, and `clear` returns to the upload screen.
- **Canvas interaction:** Move your cursor over the portrait to repel pixels, or click anywhere on the field for a radial scatter impulse.

## Name

**Gamineey** (*French origin — Gamine*): From the French feminine of *gamin*, describing a woman or girl with a playful, charming, elfin, or youthful look and spirit (famously associated with Audrey Hepburn's style).
