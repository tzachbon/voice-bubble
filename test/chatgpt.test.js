'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync,readFileSync,rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {chatGPT,planInput,reasoningSession} = require('../src/chatgpt');

const keys = crypto.generateKeyPairSync('rsa',{modulusLength:2048});
const issuer = 'https://auth.openai.com';
const client = 'oaiapp_example';
const storage = {isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s).reverse(),decryptString:b=>b.reverse().toString()};
const model = 'available';
const input = {input:[{role:'user',content:'test'}]};
function fixture(t,options={}) {
  const dir = mkdtempSync(path.join(tmpdir(),'bubble-oidc-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'chatgpt.json');
  const attempts = [], grants = [], sent = [];
  async function open(url) {
    const params = new URL(url).searchParams;
    attempts.push(params);
    const callback = new URL(params.get('redirect_uri'));
    assert.equal(callback.hostname,'127.0.0.1');
    callback.searchParams.set('state','unrelated');
    assert.equal((await fetch(callback)).status,400);
    callback.searchParams.set('state',params.get('state'));
    callback.searchParams.set('code','example');
    if (params.get('client_id') !== client) callback.searchParams.set('client_id',client);
    if (options.denied) callback.searchParams.set('error','access_denied');
    await fetch(callback);
  }
  async function request(url,opts) {
    assert.equal(opts.redirect,'error');
    if (url === issuer+'/.well-known/jwks.json') return Response.json({keys:[{kid:'k',...keys.publicKey.export({format:'jwk'})}]});
    if (url === issuer+'/api/accounts/oauth/token') {
      const form = opts.body;
      grants.push(form.get('grant_type'));
      assert.equal(form.get('client_id'),client);
      assert.equal(form.get('resource'),'https://api.openai.com/v1');
      if (form.get('grant_type') === 'refresh_token') {
        assert.equal(form.get('refresh_token'),'original');
        return Response.json({access_token:'renewed',token_type:'Bearer',expires_in:3600,refresh_token:'rotated'});
      }
      const params = attempts.at(-1);
      assert.equal(form.get('redirect_uri'),params.get('redirect_uri'));
      assert.equal(crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url'),params.get('code_challenge'));
      const payload = [{alg:'RS256',kid:'k'},{iss:issuer,aud:client,sub:'account',email:'demo@example.com',
        exp:Date.now()/1000+3600,nonce:params.get('nonce'),...options.claims}]
        .map(x=>Buffer.from(JSON.stringify(x)).toString('base64url')).join('.');
      const signature = crypto.sign('RSA-SHA256',Buffer.from(payload),keys.privateKey).toString('base64url');
      return Response.json({id_token:payload+'.'+(options.tamper?'bad':signature),scope:options.scope || params.get('scope'),
        access_token:'private-example',refresh_token:'original',token_type:'Bearer',expires_in:30});
    }
    if (url === issuer+'/api/accounts/oauth/revoke') {
      assert.equal(opts.body.get('token'),'rotated');
      return new Response('');
    }
    assert.equal(opts.headers.Authorization,'Bearer renewed');
    if (url === 'https://api.openai.com/v1/models') return Response.json({models:[
      {visibility:'hidden',slug:'other'},{visibility:'list',slug:model,display_name:'Available'}]});
    assert.equal(url,'https://api.openai.com/v1/responses');
    sent.push(JSON.parse(opts.body));
    const data = ['response.output_text.delta','response.completed'].map(type=>
      'data: '+JSON.stringify({type,delta:'Hello',response:{output:[]}})+'\r\n\r\n').join('');
    return new Response(options.truncate?data.split('\r\n\r\n')[0]+'\n':data);
  }
  const create = ()=>chatGPT(file,storage,open,request);
  return {app:create(),create,file,attempts,grants,sent};
}
test('loopback PKCE, first login, encrypted restart, serialized refresh and sign-out',async t=>{
  const {app,create,file,attempts,grants,sent} = fixture(t);
  assert.equal(await app.login(),true);
  assert.equal(attempts[0].get('client_id'),'dynamic_agent_client');
  assert.ok(!readFileSync(file,'utf8').includes('private-example'));
  const next = create();
  const [account,reply] = await Promise.all([next.catalog(),next.infer(model,input,new AbortController().signal)]);
  assert.deepEqual(account.models,[{slug:model,name:'Available'}]);
  assert.equal(reply,'Hello');
  assert.deepEqual(sent,[{...input,model,store:false,stream:true}]);
  assert.deepEqual(grants,['authorization_code','refresh_token']);
  assert.equal(await next.logout(),true);
  assert.equal(create().status().connected,false);
  assert.equal(await next.login(),false);
  assert.equal(attempts[1].get('client_id'),client);
  assert.equal(attempts[0].get('ext_agent_host_id'),attempts[1].get('ext_agent_host_id'));
  assert.notEqual(attempts[0].get('nonce'),attempts[1].get('nonce'));
});
test('denial, bad signature or identity and missing plan scope fail closed',async t=>{
  for (const options of [{denied:true},{tamper:true},{claims:{iss:'wrong'}},{claims:{nonce:'wrong'}},
    {claims:{aud:'other'}},{claims:{exp:0}},{scope:'openid profile'}]) {
    const {app,grants} = fixture(t,options);
    await assert.rejects(app.login());
    assert.equal(app.status().connected,false);
    if (options.denied) assert.deepEqual(grants,[]);
  }
});
test('truncated inference is not a successful completion',async t=>{
  const {app} = fixture(t,{truncate:true});
  await app.login();
  await assert.rejects(app.infer(model,input,new AbortController().signal),/incomplete/);
});
test('remote payload cannot set endpoints, attach images, or register arbitrary tools',()=>{
  const messages = [{role:'system',content:'short'},{role:'user',content:'hello'}];
  const tools = [{function:{name:'voice_status',description:'status',parameters:{type:'object'}}}];
  const body = planInput({messages,tools,model:'unauthorized',url:'https://example.org'});
  assert.equal(body.model,undefined);
  assert.equal(body.url,undefined);
  assert.equal(body.input[0].role,'developer');
  assert.equal(body.tools[0].type,'namespace');
  assert.throws(()=>planInput({messages,tools:[{function:{name:'shell'}}]}));
  const photo = {messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,Zm9v'}}]}]};
  assert.throws(()=>planInput(photo));
  assert.equal(planInput(photo,true).input[0].content[0].type,'input_image');
});
test('deduplication, cancellation and session expiry suppress stale results',async()=>{
  const sent = [], waiters = [];
  let valid = true;
  const agent = reasoningSession({infer:async(m,body,signal,emit)=>{
    assert.equal(m,model);
    await new Promise(resolve=>waiters.push(resolve));
    emit({done:true});
  }},model,()=>valid,(...args)=>sent.push(args));
  const packet = {messages:input.input}, id = 'a'.repeat(32);
  const first = agent.run(id,packet);
  await agent.run(id,packet);
  await agent.run(id,null);
  assert.equal(waiters.length,1);
  waiters.shift()();
  await first;
  const last = agent.run('b'.repeat(32),packet);
  valid = false;
  waiters.shift()();
  await last;
  assert.deepEqual(sent,[]);
});
