# Morsel demo video

The source of `docs/media/morsel-demo.mp4` (39.5 s, 1920x1080, 30 fps, no audio). It is a [HyperFrames](https://hyperframes.heygen.com) composition: one HTML file with a GSAP timeline.

The window is rebuilt in HTML and CSS from the app: the colors and fonts come from `src/styles/tokens.css`, the layout from `src/app/AppShell.tsx` and the meeting, note and Ask screens, and the logo from `src-tauri/icons/icon.png`. The meeting, notes and answer in the video are sample content.

## Render

Needs Node.js, ffmpeg and Chrome Headless Shell (`npx hyperframes doctor` checks them). Run from this folder:

```sh
npx hyperframes@0.10.2 check                       # lint and layout check
npx hyperframes@0.10.2 preview                     # live preview in the browser
npx hyperframes@0.10.2 render -q standard -o /tmp/raw.mp4

# Optimize the MP4 and make the GIF preview that the README shows
ffmpeg -i /tmp/raw.mp4 -c:v libx264 -crf 22 -preset slow -pix_fmt yuv420p -movflags +faststart -an ../media/morsel-demo.mp4
ffmpeg -i ../media/morsel-demo.mp4 -vf "fps=10,scale=800:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4" -loop 0 ../media/morsel-demo.gif
```

Rendering is local. It needs no account. GSAP and the fonts are in `assets/`, so a render needs no network.
