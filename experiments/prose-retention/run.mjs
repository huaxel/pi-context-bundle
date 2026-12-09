import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const here = dirname(fileURLToPath(import.meta.url));
const host = import.meta.resolve('@earendil-works/pi-coding-agent');
const original = dirname(fileURLToPath(import.meta.resolve('@foliox/transparent-compact-pi/package.json')));
assert.equal(JSON.parse(readFileSync(join(original,'package.json'))).version,'0.13.5');
const scratch = mkdtempSync(join(tmpdir(),'pi-prose-trial-'));
const trial = join(scratch,'package');
const fixture = join(here,'cases.json');
try {
  cpSync(original,trial,{recursive:true});
  symlinkSync(join(here,'../../node_modules'),join(trial,'node_modules'),'dir');
  execFileSync('git',['apply','--directory=package',join(here,'prose-retention.patch')],{cwd:scratch,stdio:'inherit'});
  const {SessionManager}=await import(host);
  const {loadExtensions}=await import(new URL('./core/extensions/loader.js',host));
  const {DEFAULT_COMPACTION_SETTINGS,prepareCompaction}=await import(new URL('./core/compaction/compaction.js',host));
  const {cases:[{prefix}]}=JSON.parse(readFileSync(fixture));
  const pinType='transparent-compact:trial-prose-pin';
  const old=prefix[0][1];
  const row='[User]: '+old;
  const digest=content=>createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0,32);
  globalThis.fetch=async()=>{throw new Error('No network is permitted in this trial');};
  delete process.env.PI_CTX_PROJECTION;
  delete process.env.MECH_COMPACT_LOOKUP_SESSION_FILE;
  process.env.MECH_COMPACT_MAIN_AGENT_LOOKUP='0';

  async function setup(file,{pin=false,filter=false}={}) {
    const {extensions,errors,runtime}=await loadExtensions([join(file,'extensions/index.ts')],process.cwd());
    assert.deepEqual(errors,[]);
    assert.equal(extensions.length,1);
    const {handlers,commands}=extensions[0];
    assert.equal(handlers.get('session_before_compact').length,1);
    const sm=SessionManager.inMemory(process.cwd());
    let capMode='on';
    runtime.getSettings=()=>({transparentCompact:{capMode,maxSummaryChars:3000}});
    runtime.appendEntry=(...args)=>sm.appendCustomEntry(...args);
    runtime.getActiveTools=()=>[];
    runtime.getAllTools=()=>[];
    const notices=[];
    const ctx={cwd:process.cwd(),mode:'tui',hasUI:true,model:{contextWindow:200000},sessionManager:sm,
      getSystemPrompt:()=>'',isIdle:()=>true,hasPendingMessages:()=>false,
      ui:{notify(text,level){notices.push({text,level});},setStatus(){}},abort(){throw Error('unexpected abort');}};
    for(const handler of handlers.get('session_start')??[]) await handler({type:'session_start',reason:'startup'},ctx);
    const time=Date.UTC(2026,11,9);
    const append=(role,text)=>sm.appendMessage({role,content:[{type:'text',text}],timestamp:time});
    if(filter) sm.appendCustomEntry('transparent-compact:aside-turn',{timestamp:time});
    const id=append('user',old);
    if(pin) sm.appendCustomEntry(pinType,{op:'set',entryId:id,digest:digest(sm.getEntry(id).message.content)});
    for(const message of prefix.slice(1,-1)) append(...message);
    async function compact() {
      const tail=append('user','Go on.');
      const branchEntries=sm.getBranch();
      const preparation=prepareCompaction(branchEntries,{...DEFAULT_COMPACTION_SETTINGS,keepRecentTokens:1});
      assert.equal(preparation?.firstKeptEntryId,tail);
      const [handler]=handlers.get('session_before_compact');
      const result=await handler({type:'session_before_compact',preparation,branchEntries,reason:'manual',signal:new AbortController().signal},ctx);
      const {summary,firstKeptEntryId,tokensBefore,details}=result.compaction;
      assert.equal(details.kind,'mech-compact');
      assert.match(summary,/trimmed="true"/);
      sm.appendCompaction(summary,firstKeptEntryId,tokensBefore,details,true);
      return {summary,details};
    }
    const fill=()=>prefix.slice(2,-1).forEach(message=>append(...message));
    const editPin=async target=>{
      const prior=notices.length;
      await commands.get('trial-retain-prose').handler(target,ctx);
      assert.deepEqual(notices.slice(prior).filter(n=>n.level==='error'),[]);
    };
    const requestText=()=>{
      let messages=sm.buildSessionContext().messages;
      for(const handler of handlers.get('context_with_system')??[]) messages=handler({type:'context_with_system',messages},ctx)?.messages??messages;
      return messages.map(m=>m.summary??(typeof m.content==='string'?m.content:m.content?.map(b=>b.text??'').join('')??'')).join('\n');
    };
    const promptOnCap=select=>{ capMode='warn'; ctx.ui.select=select; };
    const setPicker=select=>{ctx.ui.select=select;};
    const invokeInvalidPin=async target=>{ const prior=notices.length; await commands.get('trial-retain-prose').handler(target,ctx); return notices.slice(prior); };
    return {sm,id,compact,fill,editPin,requestText,promptOnCap,setPicker,invokeInvalidPin};
  }
  const base=await (await setup(original)).compact();
  const noop=await (await setup(trial)).compact();
  const stable=s=>s.split('\n').filter(l=>/^\[(User|Assistant|Tools)\]:/.test(l));
  assert.deepEqual(stable(base.summary),stable(noop.summary));
  assert(!base.summary.includes(row));
  console.log('Pass: no pin preserves baseline capped dialogue');

  const run=await setup(trial,{pin:true});
  const first=await run.compact();
  assert.equal(first.summary.split(row).length-1,1);
  assert(!first.summary.includes('I’ll prepare the comparison offline'));
  assert(first.summary.indexOf(row)<first.summary.indexOf('[User]: Checklist item'));
  assert(first.details.span.lines.includes(row));
  assert(!('protectedLines' in first.details.span),'protection must not be persisted in canonical span');
  const fork=run.sm.getLeafId();
  run.fill();
  assert((await run.compact()).summary.includes(row));
  console.log('Pass: real cap retains one user row in place across repeated compaction');

  for(const [id,mutate] of [
   ['clear',()=>run.sm.appendCustomEntry(pinType,{op:'clear'})],
   ['replace context',()=>run.sm.appendContextEdit(run.id,{content:[{type:'text',text:'Edited condition.'}]})],
   ['omit context',()=>run.sm.appendContextEdit(run.id,null)],
  ]) {
    run.sm.branch(fork);
    mutate();
    run.fill();
    assert(!(await run.compact()).summary.includes(row),id);
    console.log(`Pass: ${id} prevents retaining old wording on next compaction`);
  }
  const filtered=await (await setup(trial,{pin:true,filter:true})).compact();
  assert(!filtered.summary.includes(row));
  assert.match(filtered.summary,/Turn manually filtered/);
  console.log('Pass: real aside filtering wins over the prose pin');

  const immediate=await setup(trial,{pin:true});
  await immediate.compact();
  const compactEntry=immediate.sm.getLeafEntry();
  const pinBefore=immediate.sm.getBranch();
  const replacement=pinBefore.find(e=>e.type==='message' && e.message.role==='user' && e.message.content.some(b=>b.text?.startsWith('Checklist item 01')));
  assert(replacement);
  assert(immediate.requestText().includes(row));
  await immediate.editPin('clear');
  assert(!immediate.requestText().includes(row));
  assert.equal(immediate.sm.getBranch().filter(e=>e.type==='compaction').length,1);
  assert.equal(immediate.sm.getLeafEntry().data.compactionId,compactEntry.id);
  assert.deepEqual(immediate.sm.getLeafEntry().data.prosePinUpdate,{op:'clear'});
  await immediate.editPin(immediate.id);
  assert(immediate.requestText().includes(row));
  await immediate.editPin(replacement.id);
  assert(!immediate.requestText().includes(row));
  assert(immediate.requestText().includes(replacement.message.content[0].text));
  assert.equal(immediate.sm.getBranch().filter(e=>e.type==='compaction').length,1);
  assert.equal(immediate.sm.getLeafEntry().data.prosePinUpdate.entryId,replacement.id);
  console.log('Pass: clear, set, and replace take effect in the next request without recompaction');

  const cancelled=await setup(trial,{pin:true});
  await cancelled.compact();
  const leaf=cancelled.sm.getLeafId();
  let prompted=0;
  cancelled.promptOnCap(()=>{prompted++;return 'Cancel checkpoint update';});
  await cancelled.editPin('clear');
  assert.equal(prompted,1);
  assert.equal(cancelled.sm.getLeafId(),leaf);
  assert(cancelled.requestText().includes(row));
  console.log('Pass: cancelling checkpoint review changes neither the saved revision nor the effective pin');

  const picked=await setup(trial,{pin:true});
  await picked.compact();
  const expected=picked.sm.getBranch().find(e=>e.type==='message' && e.message.role==='user' && e.message.content.some(b=>b.text?.startsWith('Checklist item 24')));
  assert(expected);
  picked.setPicker((_title,labels)=>{
    assert(labels.length<=25);
    assert(labels.includes('Clear current prose pin'));
    return labels.find(label=>label.startsWith(`${expected.id}:`));
  });
  await picked.editPin('');
  assert.equal(picked.sm.getLeafEntry().data.prosePinUpdate.entryId,expected.id);
  assert(!picked.requestText().includes(row));
  let before=picked.sm.getLeafId();
  picked.setPicker(()=>undefined);
  await picked.editPin('');
  assert.equal(picked.sm.getLeafId(),before);
  const revisionCount=()=>picked.sm.getBranch().filter(e=>e.type==='custom' && e.customType==='transparent-compact:filter-revision').length;
  const revisions=revisionCount();
  picked.setPicker((_title,labels)=>{picked.sm.appendCustomEntry('fixture:leaf-moved',{});return labels[0];});
  await picked.editPin('');
  assert.equal(revisionCount(),revisions);
  assert.equal(picked.sm.getLeafEntry().customType,'fixture:leaf-moved');
  picked.setPicker((_title,labels)=>labels.find(label=>label==='Clear current prose pin'));
  await picked.editPin('');
  assert.deepEqual(picked.sm.getLeafEntry().data.prosePinUpdate,{op:'clear'});
  console.log('Pass: picker selects by source, supports clear, and leaves state alone on cancellation or branch movement');

  const hidden=await setup(trial,{filter:true});
  await hidden.compact();
  before=hidden.sm.getLeafId();
  const rejected=await hidden.invokeInvalidPin(hidden.id);
  assert.equal(rejected.at(-1)?.level,'error');
  assert.equal(hidden.sm.getLeafId(),before);
  console.log('Pass: direct source selection rejects a filtered turn');

} finally {
  rmSync(scratch,{recursive:true});
}
