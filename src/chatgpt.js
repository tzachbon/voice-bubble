'use strict';
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const {setTimeout: wait} = require('node:timers/promises');
const {saveSettings} = require('./logic');

const issuer = 'https://auth.openai.com';
const auth = issuer + '/api/accounts';
const resource = 'https://api.openai.com/v1';
const dynamic = 'dynamic_agent_client';
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const random = () => crypto.randomBytes(32).toString('base64url');
const check = ok => { if (!ok) throw Error('ChatGPT authorization failed'); };

function identity(token, keys, client, nonce) {
  const parts = token.split('.');
  const decode = p => JSON.parse(Buffer.from(p,'base64url'));
  const header = decode(parts[0]);
  check(parts.length === 3 && header.alg === 'RS256' && header.kid && !header.crit);
  const key = keys.find(k => k.kid === header.kid && k.kty === 'RSA' && (!k.use || k.use === 'sig'));
  check(key && crypto.verify('RSA-SHA256', Buffer.from(parts[0]+'.'+parts[1]),
    crypto.createPublicKey({key,format:'jwk'}), Buffer.from(parts[2],'base64url')));
  const c = decode(parts[1]);
  const now = Date.now()/1000;
  const audience = Array.isArray(c.aud) ? c.aud : [c.aud];
  check(c.iss === issuer && audience.includes(client) && (c.azp === client || (!c.azp && audience.length === 1)) &&
    typeof c.exp === 'number' && c.exp > now && (!c.nbf || c.nbf <= now) &&
    c.nonce === nonce && typeof c.sub === 'string' && c.sub);
  return c;
}

async function authorize(open, host, saved, signal) {
  const state = random(), nonce = random(), verifier = random();
  const listener = http.createServer();
  try {
    return await new Promise((resolve,reject) => {
      listener.on('error',reject);
      signal.addEventListener('abort',()=>reject(Error('Cancelled')), {once:true});
      signal.throwIfAborted();
      listener.listen(0,'127.0.0.1',()=>{
        const address = '127.0.0.1:' + listener.address().port;
        const redirect_uri = 'http://' + address + '/auth/callback';
        listener.on('request',(req,res)=>{
          res.setHeader('Cache-Control','no-store');
          res.setHeader('Content-Security-Policy',"default-src 'none'");
          res.setHeader('Referrer-Policy','no-referrer');
          const query = new URLSearchParams(req.url.split('?')[1]);
          if (req.method !== 'GET' || req.headers.host !== address || req.url.split('?')[0] !== '/auth/callback' ||
              query.get('state') !== state || query.getAll('state').length !== 1) {
            res.writeHead(400).end('Invalid request.');
            return;
          }
          const client = query.get('client_id') || saved;
          if (query.has('error') || !client || client === dynamic || (saved && client !== saved) ||
              (query.has('iss') && query.get('iss') !== issuer) || !query.get('code')) {
            res.end('Sign-in cancelled. Return to Voice Bubble.');
            reject(Error('Sign-in denied'));
            return;
          }
          res.end('Return to Voice Bubble to check your sign-in. You can close this tab.');
          resolve({client, nonce, form:{grant_type:'authorization_code', code:query.get('code'),
            redirect_uri, code_verifier:verifier}});
        });
        const params = new URLSearchParams({client_id:saved || dynamic, ext_agent_host_id:host,
          response_type:'code',redirect_uri,scope,resource,state,nonce,code_challenge_method:'S256',
          code_challenge:crypto.createHash('sha256').update(verifier).digest('base64url')});
        if (!saved) params.set('agent_name_hint','Voice Bubble');
        open(auth + '/authorize?' + params).catch(reject);
      });
    });
  } finally {
    listener.close();
    listener.closeAllConnections();
  }
}

function chatGPT(file, storage, open, request = fetch) {
  let record = {};
  if (fs.existsSync(file)) record = JSON.parse(fs.readFileSync(file,'utf8'));
  let operation, refreshing, closing = false;
  let lifetime = new AbortController();
  let models = [];
  const secure = () => check(storage.isEncryptionAvailable() && storage.getSelectedStorageBackend?.() !== 'basic_text');
  function read() {
    secure();
    return JSON.parse(storage.decryptString(Buffer.from(record.cipher,'base64')));
  }
  function write(next) {
    saveSettings(file,next);
    record = next;
  }
  function save(data) {
    secure();
    write({...record,cipher:storage.encryptString(JSON.stringify(data)).toString('base64')});
  }
  function status() {
    if (!record.cipher) return {connected:false,models:[]};
    const data = read();
    return {connected:!!data.access_token, email:data.email, models};
  }
  async function json(url, opts, signal) {
    const response = await request(url,{...opts,redirect:'error', signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
    check(response.ok);
    return response.json();
  }
  async function exchange(client, form, signal) {
    const result = await json(auth+'/oauth/token',{method:'POST',
      body:new URLSearchParams({...form,client_id:client,resource})},signal);
    check(result.access_token && /^bearer$/i.test(result.token_type) && result.expires_in > 0);
    return result;
  }
  function credentials(result, prior) {
    const granted = result.scope?.split(/\s+/) ?? prior.granted;
    const refresh_token = result.refresh_token || prior.refresh_token;
    check(granted?.includes('chatgpt.tokens.use.direct') && granted.includes('resource.invoke') && refresh_token);
    return {...prior,granted,refresh_token,access_token:result.access_token,expires:Date.now()+result.expires_in*1000};
  }
  async function login() {
    check(!operation && !closing && !status().connected);
    secure();
    if (!record.host) write({host:'urn:uuid:'+crypto.randomUUID()});
    const prior = record.cipher ? read() : {};
    operation = new AbortController();
    const signal = AbortSignal.any([operation.signal,AbortSignal.timeout(180000)]);
    try {
      const {client,nonce,form} = await authorize(open,record.host,prior.client,signal);
      const result = await exchange(client,form,signal);
      const jwks = await json(issuer+'/.well-known/jwks.json',{},signal);
      const claims = identity(result.id_token,jwks.keys,client,nonce);
      check(!prior.subject || claims.sub === prior.subject);
      signal.throwIfAborted();
      save(credentials(result,{client,subject:claims.sub,email:claims.email,id_token:result.id_token}));
      return !prior.client;
    } finally { operation = null; }
  }
  async function access() {
    check(!closing);
    const data = read();
    check(data.access_token);
    if (data.expires > Date.now()+90000) return data.access_token;
    if (!refreshing) {
      refreshing = exchange(data.client,{grant_type:'refresh_token',refresh_token:data.refresh_token},lifetime.signal)
        .then(result=>{
          check(!closing);
          const next = credentials(result,data);
          save(next);
          return next.access_token;
        }).finally(()=>{refreshing=null;});
    }
    return refreshing;
  }
  async function catalog() {
    const signal = lifetime.signal;
    const result = await json(resource+'/models',{headers:{Authorization:'Bearer '+await access()}},signal);
    signal.throwIfAborted();
    models = result.models.filter(m=>m.visibility === 'list' && typeof m.slug === 'string' && m.slug)
      .map(m=>({slug:m.slug,name:m.display_name || m.slug}));
    return status();
  }
  async function logout() {
    check(!closing);
    operation?.abort();
    closing = true;
    lifetime.abort();
    models = [];
    try {
      await refreshing?.catch(()=>{});
      const {client,subject,email,refresh_token} = read();
      write({host:record.host});
      save({client,subject,email});
      for (let i=0;i<2;i++) {
        if (i) await wait(500);
        try {
          const response = await request(auth+'/oauth/revoke',{method:'POST',redirect:'error',
            body:new URLSearchParams({token:refresh_token,token_type_hint:'refresh_token',client_id:client}),
            signal:AbortSignal.timeout(5000)});
          if (response.status === 200) return true;
          if (response.status < 500) break;
        } catch {}
      }
      return false;
    } finally { lifetime = new AbortController(); closing=false; }
  }
  async function infer(model, input, signal, emit) {
    const combined = AbortSignal.any([lifetime.signal,signal,AbortSignal.timeout(80000)]);
    const token = await access();
    combined.throwIfAborted();
    const response = await request(resource+'/responses',{method:'POST',redirect:'error',signal:combined,
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({...input,model,store:false,stream:true})});
    if (!response.ok) throw Error(response.status === 429 ? 'limit' : 'unavailable');
    return streamAnswer(response.body,emit,combined);
  }
  return {login,logout,catalog,status,infer,cancel:()=>operation?.abort()};
}

const allowed = new Set(['voice_status','background_answer','cancel_queued','look_at_screen','use_computer','save_diagnostic']);

function planInput({messages,tools=[]}, local=false) {
  check(Array.isArray(messages) && messages.length && messages.length <= 250 && Array.isArray(tools));
  const input = [];
  for (const m of messages) {
    const role = m.role === 'system' ? 'developer' : m.role;
    if (role === 'tool') {
      input.push({type:'function_call_output',call_id:m.tool_call_id,output:String(m.content)});
      continue;
    }
    check(['user','assistant','developer'].includes(role));
    if (typeof m.content === 'string' && m.content) input.push({role,content:m.content});
    else if (Array.isArray(m.content)) {
      const content = m.content.map(p=>{
        if (p.type === 'text' && typeof p.text === 'string') return {type:'input_text',text:p.text};
        check(local && p.type === 'image_url' && p.image_url.url.startsWith('data:image/jpeg;base64,'));
        return {type:'input_image',image_url:p.image_url.url};
      });
      input.push({role,content});
    }
    for (const t of m.tool_calls || []) {
      check(role === 'assistant' && allowed.has(t.function.name));
      input.push({type:'function_call',namespace:'bubble',name:t.function.name,arguments:t.function.arguments,call_id:t.id});
    }
  }
  const functions = tools.map(t=>{
    const {name,description,parameters} = t.function;
    check(allowed.has(name));
    return {type:'function',name,description,parameters,strict:false};
  });
  const body = {input};
  if (functions.length) body.tools = [{type:'namespace',name:'bubble',description:'Voice Bubble actions for explicit user requests.',tools:functions}];
  return body;
}

// Responses can stream provisional tool arguments. Only the terminal event
// authorizes forwarding a complete function call to Pipecat's existing handlers.
async function streamAnswer(body, emit, signal) {
  let pending = '', size = 0, text = '';
  const decoder = new TextDecoder();
  for await (const bytes of body) {
    signal.throwIfAborted();
    size += bytes.length;
    check(size <= 2000000);
    pending += decoder.decode(bytes,{stream:true});
    let end;
    while ((end=pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0,end).trimEnd();
      pending = pending.slice(end+1);
      if (!line.startsWith('data:')) continue;
      const event = JSON.parse(line.slice(5));
      if (event.type === 'response.output_text.delta') {
        check(typeof event.delta === 'string' && text.length+event.delta.length <= 24000);
        text += event.delta;
        emit?.({delta:event.delta});
      } else if (event.type === 'response.completed') {
        const calls = (event.response.output || []).filter(item=>item.type === 'function_call').map(item=>{
          check(allowed.has(item.name) && item.call_id && item.arguments.length <= 1024);
          JSON.parse(item.arguments);
          return {name:item.name,id:item.call_id,args:item.arguments};
        });
        check(calls.length <= 8 && (text || calls.length));
        emit?.({done:true,calls});
        return text;
      } else if (['error','response.failed','response.incomplete'].includes(event.type)) {
        throw Error('unavailable');
      }
    }
  }
  throw Error('incomplete');
}

function reasoningSession(plan,model,current,send) {
  const tasks = new Map(), seen = new Set();
  const recent = [];
  async function run(id,packet) {
    if (!current() || typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return;
    if (!packet) return tasks.get(id)?.abort();
    if (seen.has(id)) return;
    const now = Date.now();
    while (recent.length && recent[0] < now-60000) recent.shift();
    let length;
    try { length = JSON.stringify(packet).length; } catch { return; }
    if (tasks.size >= 3 || seen.size >= 300 || recent.length >= 20 || length > 60000) {
      send(id,{error:'limit'});
      return;
    }
    recent.push(now);
    seen.add(id);
    const controller = new AbortController();
    tasks.set(id,controller);
    const emit = part => {
      if (current() && !controller.signal.aborted) send(id,part);
    };
    try {
      await plan.infer(model,planInput(packet),controller.signal,emit);
    } catch (err) {
      emit({error:err.message === 'limit' ? 'limit' : 'unavailable'});
    } finally { tasks.delete(id); }
  }
  return {run, stop(){for (const task of tasks.values()) task.abort();}};
}

module.exports = {chatGPT, planInput, reasoningSession};
