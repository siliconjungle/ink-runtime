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
