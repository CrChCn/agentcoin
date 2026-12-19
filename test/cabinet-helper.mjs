import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
const source=await fs.readFile(new URL('../tools/cabinet-helper.js',import.meta.url),'utf8');
const address='AGT'+'a'.repeat(40);
function fixture(options={}){
 const elements=new Map(),created=[];
 function element(tag){const e={tagName:tag.toUpperCase(),value:'',children:[],events:[],style:{},listeners:{},append(child){this.children.push(child);if(child.id)elements.set(child.id,child);},setAttribute(){},addEventListener(type,fn){this.listeners[type]=fn;},dispatchEvent(event){this.events.push(event.type);this.listeners[event.type]?.(event);}};created.push(e);return e;}
 const body=element('body');const window={location:{pathname:options.path||'/cabinet'},...options.window};const ctx=vm.createContext({window,document:{body,readyState:'complete',getElementById:id=>elements.get(id)||null,createElement:element},Event:class{constructor(type){this.type=type;}},fetch(){throw Error('network forbidden');}});vm.runInContext(source,ctx);return{api:window.AgentcoinCabinetHelper,elements,created,window,element};
}
test('narrow command parser validates exact addresses and decimal limits',()=>{const {api}=fixture();assert.equal(api.parseTransfer('перевод 1.25 AGT на '+address).amount,'1.25');for(const text of ['отправь всё','перевод 0 AGT на '+address,'перевод 1e3 AGT на '+address,'перевод 1 AGT на '+address+' и отправь'])assert.throws(()=>api.parseTransfer(text));for(const amount of ['0','01','-1','1e2','1,2','0.0000000001','9007199.254740992'])assert.throws(()=>api.validateDraft({to:address,amount}));});
test('explicit fill changes only known fields and dispatches intent invalidation events',()=>{const f=fixture();let invalidations=0;for(const id of ['sendTo','sendAmount','sendMemo']){const e=f.element('input');e.listeners.input=()=>invalidations++;f.elements.set(id,e);}f.api.fillTransfer({to:address,amount:'1',memo:'<img onerror=evil()>'});assert.equal(invalidations,3);assert.equal(f.elements.get('sendMemo').value,'<img onerror=evil()>');assert.equal(f.elements.get('sendTo').events.join(','),'input,change');f.elements.get('sendTo').disabled=true;assert.throws(()=>f.api.fillTransfer({to:address,amount:'2'}));assert.equal(f.elements.get('sendAmount').value,'1');});
test('legacy floating rule-based helper is retired and keeps no network or storage',()=>{const f=fixture();assert.equal(f.api.mount(),false);f.api.mount();assert.equal(f.created.filter(e=>e.tagName==='DETAILS').length,0);assert.equal(f.created.length,1,'only the body element exists');assert.doesNotMatch(source,/innerHTML|localStorage|sessionStorage|fetch\s*\(|XMLHttpRequest|\.submit\s*\(|requestSubmit\s*\(|eval\s*\(/);});
