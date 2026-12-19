'use strict';
const {randomUUID}=require('node:crypto');

// Bodies never go through the command parser, renderer task events or planner.
function workingDrafts(changed) {
  const bodies=new Map(),jobs=new Map();
  let text='';
  function trim(){
    while (bodies.size>20) {
      const id=bodies.keys().next().value;
      bodies.delete(id);
      for (const [job,value] of jobs) if(value===id)jobs.delete(job);
    }
  }
  return {
    get text(){return text;},set text(value){text=value;},changed(){changed(text);},
    save(body){
      const id=randomUUID();
      bodies.set(id,body); text=body; trim(); changed(text);
      return id;
    },
    bind(job,id){
      if (bodies.has(id))jobs.set(job,id);
    },
    get(id){return bodies.get(id);},
    forJob(job){return bodies.get(jobs.get(job));},
    release(job) {
      const id=jobs.get(job);
      jobs.delete(job);
      if(id)bodies.delete(id);
    },
    clear(){bodies.clear();jobs.clear();if(text){text='';changed(text);}},
  };
}
module.exports={workingDrafts};
