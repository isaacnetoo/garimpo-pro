import { BaseCollector } from "../base.js";

function decodeXml(value="") { return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1").replace(/&amp;/g,"&").replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&lt;/g,"<").replace(/&gt;/g,">").trim(); }
function tag(block, name) { const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`,"i")); return m ? decodeXml(m[1]) : ""; }
export class RssCollector extends BaseCollector {
  constructor(){ super("rss"); }
  async read(url) {
    const parsed = new URL(url);
    if (!['http:','https:'].includes(parsed.protocol)) throw new Error("Feed deve usar HTTP ou HTTPS.");
    const response = await fetch(url,{headers:{"user-agent":"GarimpoPro/0.1 (+RSS reader)"},signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error(`Feed respondeu HTTP ${response.status}`);
    const xml = await response.text();
    return [...xml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)].map((m,i)=>{
      const b=m[2]; const linkTag=b.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?\s*>/i);
      return { externalId:tag(b,"guid")||tag(b,"id")||linkTag?.[1]||tag(b,"link")||`${url}#${i}`, title:tag(b,"title"), url:linkTag?.[1]||tag(b,"link"), description:tag(b,"description")||tag(b,"summary")||tag(b,"content:encoded") };
    }).filter(x=>x.title&&x.url);
  }
}
