'use strict';
const {randomUUID}=require('node:crypto');

// Bodies never go through the command parser, renderer task events or planner.
function workingDrafts(changed) {
  const bodies=new Map(),jobs=new Map(),pending=new Set();
  let text='';
  function trim(newest){
    while (bodies.size>20) {
      const id=Array.from(bodies.keys()).find(id=>id!==newest && !pending.has(id));
      if(!id)return;
      bodies.delete(id);
      for (const [job,value] of jobs) if(value===id)jobs.delete(job);
    }
  }
  return {
    get text(){return text;},set text(value){text=value;},changed(){changed(text);},
    save(body){
      const id=randomUUID();
      bodies.set(id,body); text=body; trim(id); changed(text);
      return id;
    },
    bind(job,id){
      if (bodies.has(id))jobs.set(job,id);
    },
    pending(id,active){if(active && bodies.has(id))pending.add(id);else pending.delete(id);},
    get(id){return bodies.get(id);},
    idForJob(job){return jobs.get(job);},
    forJob(job){return bodies.get(jobs.get(job));},
    clear(){pending.clear();bodies.clear();jobs.clear();if(text){text='';changed(text);}},
  };
}
module.exports={workingDrafts};
