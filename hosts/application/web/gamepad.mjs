// Web standard control order. Publish only normalized state and ephemeral slot
// numbers. Missing or invalid readings reset to neutral, including releases.
function level(v, min) {
  return Number.isFinite(v) ? Math.fround(Math.max(min, Math.min(1, v))) : 0;
}

export function pollPads(previous, devices, emit) {
  const active = new Map();
  for (const pad of devices) {
    if (!pad?.connected || pad.mapping !== 'standard') continue;
    const id = pad.index;
    if (Number.isInteger(id) && id >= 0 && id < 32 && !active.has(id)) active.set(id, pad);
  }
  for (const id of [...active.keys()].sort((a,b) => a-b)) {
    const pad = active.get(id);
    // A replacement can occupy the same browser index between frames. End
    // the prior connection before sampling the new controls from neutral.
    // Keep the browser's identity string local to this polling session.
    const last = previous.get(id);
    const swapped = last?.identity != null && last.identity !== pad.id;
    if (swapped) emit('Controller',{id,connected:false});
    const old = swapped ? undefined : last;
    if (!old) emit('Controller', {id,connected:true});
    const axes = Array.from({length:4}, (_,i) => level(pad.axes?.[i], -1));
    const buttons = Array.from({length:17}, (_,i) => level(pad.buttons?.[i]?.value, 0));
    axes.forEach((value,index) => {
      if (value !== (old?.axes[index] ?? 0)) emit('Axis', {id,index,value});
    });
    buttons.forEach((value,index) => {
      if (value !== (old?.buttons[index] ?? 0)) emit('PadButton', {id,index,value});
    });
    previous.set(id, {axes,buttons,identity:pad.id});
  }
  for (const id of [...previous.keys()].sort((a,b) => a-b)) {
    if (active.has(id)) continue;
    previous.delete(id);
    emit('Controller',{id,connected:false});
  }
}
