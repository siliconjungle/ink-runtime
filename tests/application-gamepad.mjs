import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pollPads} from '../hosts/application/web/gamepad.mjs';

function pad(index) {
  return {index, connected:true, mapping:'standard', axes:[0,0,0,0],
    buttons:Array.from({length:17}, () => ({value:0}))};
}
test('all four signed axes and 17 button indices produce the 52 expected transitions', () => {
  const previous=new Map(), events=[], device=pad(7);
  const poll=() => pollPads(previous, [device], (kind,payload) => events.push({kind,...payload}));
  poll();
  assert.deepEqual(events.pop(), {kind:'Controller',id:7,connected:true});
  function sample(kind,index,value) {
    if (kind==='Axis') device.axes[index]=value;
    else device.buttons[index].value=value;
    poll();
    poll();
    assert.deepEqual(events.at(-1),{kind,id:7,index,value});
  }
  for(let i=0;i<4;i++) for(const v of [1,0,-1,0]) sample('Axis',i,v);
  for(let i=0;i<17;i++) {
    if(i===6 || i===7) sample('PadButton',i,0.5);
    sample('PadButton',i,1);
    sample('PadButton',i,0);
  }
  assert.equal(events.length,52);
});

test('missing, partial or invalid samples release the previous control', () => {
  const state=new Map(), rows=[], device=pad(1);
  const poll=(devices) => pollPads(state,devices,(name,item)=>rows.push([name,item]));
  device.buttons[16].value=2;
  device.buttons[4].value=0.75;
  device.axes[3]=-2;
  poll([device]);
  assert.equal(state.get(1).buttons[16],1);
  assert.equal(state.get(1).axes[3],-1);
  rows.length=0;
  device.buttons.length=6;
  device.buttons[4].value=Infinity;
  device.axes[3]=NaN;
  poll([device]);
  assert.deepEqual(rows,[
    ['Axis',{id:1,index:3,value:0}],
    ['PadButton',{id:1,index:4,value:0}],
    ['PadButton',{id:1,index:16,value:0}],
  ]);
  rows.length=0;
  poll([null, {...device,mapping:''}]);
  poll([]);
  assert.deepEqual(rows,[['Controller',{id:1,connected:false}]]);
});

test('slot order, duplicate suppression and disconnects are deterministic', () => {
  const prior=new Map(), events=[];
  const push=(_,event)=>events.push(event.id);
  pollPads(prior,[pad(99),pad(21),pad(-1)],push);
  pollPads(prior,[pad(21),pad(8),pad(4),pad(8)],push);
  pollPads(prior,[],push);
  assert.deepEqual(events,[21,4,8,4,8,21]);
});

test('another controller in a reused index starts with fresh edges between polls', () => {
  const prior=new Map(), events=[];
  const sample=(...pads)=>pollPads(prior,pads,(kind,data)=>events.push([kind,data]));
  const first={...pad(3),id:'first'}, other={...pad(8),id:'unrelated'};
  first.buttons[0].value=1;
  first.axes[1]=-1;
  other.axes[0]=0.5;
  sample(first,other);
  events.length=0;
  // Browser samples may contain new objects for the same physical pad.
  sample({...other},{...first});
  assert.deepEqual(events,[]);
  const replacement={...pad(3),id:'replacement'};
  replacement.buttons[0].value=1;
  replacement.axes[2]=0.25;
  sample(other,replacement);
  sample(other,replacement);
  assert.deepEqual(events,[
    ['Controller',{id:3,connected:false}],
    ['Controller',{id:3,connected:true}],
    ['Axis',{id:3,index:2,value:0.25}],
    ['PadButton',{id:3,index:0,value:1}],
  ]);
  events.length=0;
  sample(other,{...pad(3),id:'third'});
  assert.deepEqual(events,[
    ['Controller',{id:3,connected:false}],
    ['Controller',{id:3,connected:true}],
  ]);
});
