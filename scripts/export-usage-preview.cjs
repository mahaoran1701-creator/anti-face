const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

(async () => {
  const output = process.argv[2];
  if (!output) throw new Error('请指定输出 HTML 文件');
  const dist = path.resolve(__dirname, '../dist');
  let html = await fs.readFile(path.join(dist, 'index.html'), 'utf8');
  const inlineScripts = [];
  const script = /<script\b[^>]*src="\.\/([^"<>]+)"[^>]*><\/script>/g;
  const styles = /<link\b[^>]*href="\.\/([^"<>]+\.css)"[^>]*>/g;
  for (const match of [...html.matchAll(script)]) {
    const js = await fs.readFile(path.join(dist, match[1]), 'utf8');
    const content = js.replace(/<\/script/gi, '<\\/script');
    inlineScripts.push(content);
    html = html.replace(match[0], () => `<script type="module">${content}</script>`);
  }
  for (const match of [...html.matchAll(styles)]) {
    const css = await fs.readFile(path.join(dist, match[1]), 'utf8');
    html = html.replace(match[0], () => `<style>${css.replace(/<\/style/gi, '<\\/style')}</style>`);
  }
  const bootstrap = `
    let tries=0;
    const startUsage=setInterval(()=>{
      const button=Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Token 与费用');
      if(button){button.click();clearInterval(startUsage);}
      else if(++tries>50)clearInterval(startUsage);
    },100);
  `;
  inlineScripts.push(bootstrap);
  html = html.replace('</body>', `<script>${bootstrap}</script></body>`);
  const hashes = inlineScripts.map(content => `'sha256-${crypto.createHash('sha256').update(content).digest('base64')}'`).join(' ');
  html = html.replace("script-src 'self'", `script-src 'self' ${hashes}`);
  await fs.writeFile(output, html, 'utf8');
  console.log(`已导出单文件预览：${output}`);
})().catch(error => { console.error(error); process.exitCode = 1; });
