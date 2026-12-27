# TrueUpscale

Upscales photos up to 4 times and removes grain, entirely in the visitor's browser.
Nothing is uploaded, so hosting is only static files.

## Run it

    npm install
    npm run dev        # local development
    npm run preview    # the real build on Cloudflare's local server

## Put it on Cloudflare

    npx wrangler login
    npm run deploy

The address is printed at the end. To deploy on every push instead, connect the GitHub
repository in Cloudflare under Workers, with build command `npm run build` and deploy
command `npx wrangler deploy`.

## Set your address first

Put the public address in `site.config.json`, for example `{ "url": "https://trueupscale.com" }`,
then deploy. This adds the canonical links, share image and `sitemap.xml` that Google needs.
If you change the address later, change it there and deploy again.

After the first deploy, add the site in Google Search Console and submit `/sitemap.xml`.

## How it fits together

| File | Job |
|---|---|
| `content/pages.mjs` | All page text, titles and questions. Add a page by adding an entry |
| `content/template.html` | The layout shared by every page |
| `scripts/build-pages.mjs` | Turns both into HTML, `robots.txt` and `sitemap.xml` |
| `src/main.ts` | Page behaviour |
| `src/viewer.ts` | Before/after comparison and zoom |
| `src/worker.ts` | Cuts the photo into tiles, runs the model, corrects colour, joins it up |
| `src/files.ts` | Downloads models once and keeps them on the device |
| `src/sw.template.js` | Makes the page open offline |
| `public/_headers` | Security rules. The two Cross-Origin lines also allow multi-core processing, so keep them |
| `tools/convert_models.py` | Rebuilds `public/models` from the official Real-ESRGAN files |

If you change anything in `public/models`, raise the number in `files-v2` in `src/files.ts`,
or returning visitors keep the old models.

Real-ESRGAN is BSD 3-Clause and ONNX Runtime is MIT. Both allow commercial use if their notices
stay with the app, which is what `public/licenses.txt` is for.
