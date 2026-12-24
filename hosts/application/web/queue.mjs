// A deferred completion can outlive the physical work by an entire poll
// interval (https://bugzilla.mozilla.org/show_bug.cgi?id=2008103). A single
// empty submission gives such queues a chance to report progress. It never
// stands in for completion and never queues another frame or timer.
export async function drain(queue,closed) {
  const completion=queue.onSubmittedWorkDone();
  const timer=setTimeout(()=>{
    if(!closed()) {
      try{queue.submit([]);}
      catch { /* The original fence and device loss observer remain authoritative. */ }
    }
  },2);
  try{await completion;}
  finally{clearTimeout(timer);}
}

// The queue snapshots writeBuffer inputs. Keep at most 32 MiB of startup
// copies outstanding, including when a single storage buffer is larger.
// The last partial batch stays ordered before the first draw on this queue.
export async function seedBuffers(queue,buffers,words,closed,capacity=8*1024*1024) {
  if(!Number.isSafeInteger(capacity)||capacity<=0)throw new RangeError('Invalid upload window');
  let available=capacity;
  for(const [name,data] of Object.entries(words)) {
    let offset=0;
    while(offset<data.length) {
      if(!available) {
        await drain(queue,closed);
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
