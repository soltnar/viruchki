import http from 'node:http';
import fs from 'node:fs';
const page = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/styles.css"><body><main class="container"><section class="panel"><h2>Настройки</h2>
<section class="settings-group" id="telegramSettings" hidden><details id="telegramSettingsDetails" open>
<summary><h3>Telegram — сотрудники и рассылка</h3></summary><p class="hint">Новые сотрудники получают доступ к продажам только после назначения ресторанов или складов. Рассылка для них выключена.</p>
<p id="telegramSettingsStatus" role="status"></p><div id="telegramSettingsContent"></div></details></section></section></main>
<script>
const user = {id:123456789,firstName:'Тестовый',lastName:'Сотрудник',username:'test',status:'pending',admin:false,revision:'preview',salesAccess:{mode:'limited',restaurants:[],warehouseIds:[]},mailing:{enabled:false,kind:'all',excludedRestaurants:[]}};
window.fetch = async (url,options={}) => {
 const snapshot={time:'07:00',users:[user],newUserRevision:'new'};
 const catalog={restaurants:['Самурай, Парк Швейцария','Самурай, Белинского, 61'],warehouses:[{id:'k1',name:'Самурай, Парк Швейцария (КУХНЯ)',restaurant:'Самурай, Парк Швейцария'},{id:'b1',name:'Самурай, Парк Швейцария (БАР)',restaurant:'Самурай, Парк Швейцария'}]};
 if(options.method==='POST'){const body=JSON.parse(options.body);Object.assign(user,body);user.revision='saved';}
 return {ok:true,json:async()=>String(url).includes('catalog')?catalog:snapshot};
};
</script><script src="/telegram-settings.js"></script><script>TelegramSettings.configure({auth:{getSession:async()=>({data:{session:{access_token:'preview-only'}}})}},true);</script></body></html>`;
http.createServer((req,res)=>{
  if(req.url==='/'){res.setHeader('Content-Type','text/html; charset=utf-8');res.end(page);return;}
  if(!['/styles.css','/telegram-settings.js'].includes(req.url)){res.writeHead(404);res.end();return;}
  res.setHeader('Content-Type',req.url.endsWith('.css')?'text/css':'application/javascript');
  res.end(fs.readFileSync(`.${req.url}`));
}).listen(4188,'127.0.0.1',()=>console.log('UI fixture: http://127.0.0.1:4188 (synthetic users only)'));
