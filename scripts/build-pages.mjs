// Writes one HTML file per page, plus robots.txt and sitemap.xml.
// Set the public address once in site.config.json, or as SITE_URL.
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { pages } from '../content/pages.mjs'
const site = (process.env.SITE_URL || JSON.parse(readFileSync('site.config.json')).url || '').replace(/\/+$/, '')
if (!site) console.warn('\n  No address in site.config.json, so canonical links, share image and sitemap are left out.\n')
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')

const shot = (img, title, note, alt) => `<figure class="shot shot-${img}"><div class="cmp">
<img src="/samples/${img}-after.webp" srcset="/samples/${img}-after-800.webp 800w, /samples/${img}-after.webp ${img === 'grain' ? 1200 : 1600}w" sizes="(max-width: 860px) 100vw, ${img === 'travel' ? '1180px' : '580px'}" width="1200" height="${img === 'travel' ? 801 : 800}" loading="lazy" decoding="async" alt="After upscaling: ${alt}">
<img class="b" src="/samples/${img}-before.webp" width="1200" height="${img === 'travel' ? 801 : 800}" loading="lazy" decoding="async" alt="Before upscaling: ${alt}">
<input type="range" min="0" max="100" value="50" aria-label="Compare before and after: ${title}"><span aria-hidden="true"></span></div>
<figcaption><b>${title}</b> ${note}</figcaption></figure>`

const graph = p => {
  const g = [{ '@type': 'WebApplication', name: 'TrueUpscale', ...(site && { url: site + '/' , image: site + '/share.jpg' }),
    description: pages[0].description, applicationCategory: 'MultimediaApplication', operatingSystem: 'Any', browserRequirements: 'Requires JavaScript and WebAssembly',
    isAccessibleForFree: true, offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    featureList: ['Upscale images 2x and 4x', 'Remove grain and compression marks', 'Anime and art model', 'Works offline after first use', 'Photos are not uploaded'] },
  { '@type': 'FAQPage', mainEntity: p.faq.map(f => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })) }]
  if (site && p.path === '/') g.push({ '@type': 'WebSite', name: 'TrueUpscale', url: site + '/' })
  if (site && p.path !== '/') g.push({ '@type': 'BreadcrumbList', itemListElement: [
    { '@type': 'ListItem', position: 1, name: 'TrueUpscale', item: site + '/' }, { '@type': 'ListItem', position: 2, name: p.h1, item: site + p.path }] })
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': g }).replace(/</g, '\\u003c')
}
const template = readFileSync('content/template.html', 'utf8')
for (const p of pages) {
  const s = p.sample
  const links = pages.map(q => `<a href="${q.path}"${q === p ? ' aria-current="page"' : ''}>${q.nav}</a>`).join('')
  const abs = site ? `<link rel="canonical" href="${site}${p.path}">
<meta property="og:url" content="${site}${p.path}">
<meta property="og:image" content="${site}/share.jpg">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="A cat photo, before and after upscaling">
<meta name="twitter:card" content="summary_large_image">` : ''
  const v = {
    title: esc(p.title), description: esc(p.description), abs, json: graph(p), h1: p.h1, lede: p.lede, preset: p.preset, nav: links,
    img: s.img, w: s.w, h: s.h, bw: s.bw, bh: s.bh, alt: s.alt,
    body: p.body.replace(/\{\{shot:([^|]+)\|([^|]+)\|([^|]+)\|([^}]+)\}\}/g, (_, ...a) => shot(...a)),
    faq: p.faq.map(f => `<details><summary>${f.q}</summary><p>${f.a}</p></details>`).join('\n    '),
  }
  const dir = '.' + p.path
  mkdirSync(dir, { recursive: true })
  writeFileSync(dir + 'index.html', template.replace(/\{\{(\w+)\}\}/g, (_, k) => { if (!(k in v)) throw new Error(k); return v[k] }))
}
writeFileSync('public/robots.txt', `User-agent: *\nAllow: /\n${site ? `\nSitemap: ${site}/sitemap.xml\n` : ''}`)
if (site) writeFileSync('public/sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${pages.map(p => `<url><loc>${site}${p.path}</loc></url>`).join('\n')}\n</urlset>\n`)
else rmSync('public/sitemap.xml', { force: true })
