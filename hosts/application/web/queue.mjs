// A deferred completion can outlive the physical work by an entire poll
// interval (https://bugzilla.mozilla.org/show_bug.cgi?id=2008103). A single
// empty submission gives such queues a chance to report progress. It never
// stands in for completion and never queues another frame or timer.
export class PresentationTimeout extends Error {}
export async function drain(queue,closed,watch) {
  return waitForCompletion(queue,closed,queue.onSubmittedWorkDone(),watch);
}
async function waitForCompletion(queue,closed,completion,watch) {
  const timer=setTimeout(()=>{
    if(!closed()) {
      try{queue.submit([]);}
      catch { /* The original fence and device loss observer remain authoritative. */ }
    }
  },2);
  // A destroyed device need not settle its old fence promptly. One deadline
  // per blocked wait, never a timer per queued frame or a replacement fence.
  let deadline,abort;
  try{
    if(!watch)return await completion;
    const {signal,timeout}=watch;
    await Promise.race([completion,new Promise((_,reject)=>{
      abort=()=>reject(signal.reason);
      if(signal.aborted)return abort();
      signal.addEventListener('abort',abort,{once:true});
      if(timeout)deadline=setTimeout(()=>reject(new PresentationTimeout('GPU submission timed out')),timeout);
    })]);
  }finally{
    clearTimeout(timer);
    if(deadline!==undefined)clearTimeout(deadline);
    if(abort)watch.signal.removeEventListener('abort',abort);
  }
}

// Fence the command buffer when it is submitted. Waiting on a new queue
// fence at the next draw would also stall on the newer frame and its writes.
// At most two submissions remain in flight, even across split-screen layers.
export function submissionWindow(queue,closed,watch){
  const entries=[];
  return {
    get busy(){return entries.length!==0;},
    get full(){return entries.length===2;},
    submitted(){
      if(entries.length===2)throw new Error('GPU submission window exceeded');
      const entry={ready:false,failed:false};
      // Attach the rejection handler immediately. Loss can precede the
      // next frame, or close the renderer without another acquire.
      entry.done=Promise.resolve(queue.onSubmittedWorkDone()).then(
        ()=>{entry.ready=true;},
        error=>{entry.ready=true;entry.failed=true;entry.error=error;});
      entries.push(entry);
    },
    async acquire(){
      const first=entries[0];
      if(!first)return;
      if(!first.ready)await waitForCompletion(queue,closed,first.done,watch);
      if(first.failed)throw first.error;
      if(closed())throw new Error('Closed renderer during submission');
      if(first===entries[0])entries.shift();
    },
    // A completed full fence or readback covers all earlier submissions.
    reset(){
      const failed=entries.find(e=>e.failed);
      if(failed)throw failed.error;
      entries.length=0;
    },
  };
}

// The queue snapshots writeBuffer inputs. Keep at most 32 MiB of startup
// copies outstanding, including when a single storage buffer is larger.
// The last partial batch stays ordered before the first draw on this queue.
export async function seedBuffers(queue,buffers,words,closed,capacity=8*1024*1024,watch) {
  if(!Number.isSafeInteger(capacity)||capacity<=0)throw new RangeError('Invalid upload window');
  let available=capacity;
  for(const [name,data] of Object.entries(words)) {
    let offset=0;
    while(offset<data.length) {
      if(!available) {
        await drain(queue,closed,watch);
        available=capacity;
      }
      if(closed())throw new Error('Closed renderer during initial upload');
      const length=Math.min(available,data.length-offset);
      queue.writeBuffer(buffers[name],offset*4,data.subarray(offset,offset+length));
      available-=length;
      offset+=length;
    }
  }
}
