import { createBb } from '../../src/bb.mjs';
import { createBbActions } from '../../src/bb-actions.mjs';
import { CONTENT, COURSE, createFake } from './bb-browser.mjs';

const fake = createFake();
const bb = createBb({ dataDir: process.argv[2], withSchoolContext: async (operation) => operation(fake.context) });
let approvals = 0, decide, ready;
const actions = createBbActions({ bb, approve: async () => {
  approvals += 1;
  return new Promise((resolve) => {
    decide = resolve;
    process.send({type:'window'});
  });
} });

process.on('message', async ({type, value}) => {
  try {
    if (type === 'prepare') {
      const draft = await actions.request({courseId:COURSE, contentId:CONTENT});
      ready = await actions.prepare({id:draft.id, files:[{filename:'synthetic.pdf', data:Buffer.from('synthetic-submission')}]});
      process.send({type:'prepared', preparationId:ready.preparation.preparationId, sha256:ready.preparation.contentSha256});
    } else if (type === 'confirm') {
      let outcome;
      try {
        const result = await actions.confirm({id:ready.id, sha256:ready.preparation.contentSha256});
        outcome = {state:result.preparation.state};
      } catch (error) {
        outcome = error.code === 'bb'
          ? {message:error.message}
          : {code:error.code};
      }
      process.send({type:'outcome', ...outcome, approvals, posts:fake.sim.posts});
    } else if (type === 'decision') decide(value);
    else if (type === 'clock') Date.now = () => value;
  } catch (error) {
    process.send({type:'error', message:error.stack});
  }
});

process.send({type:'ready'});
