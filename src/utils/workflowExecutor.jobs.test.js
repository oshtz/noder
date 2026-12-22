/** Requests already sent to a provider stay with their node until they are over. */
import { beforeEach, expect, it, vi } from 'vitest';
import { runPreparedRequest } from '../engine/providers';
import { executeWorkflow, previewWorkflow } from './workflowExecutor';

vi.mock('../engine/providers', async (original) => ({
  ...(await original()),
  runPreparedRequest: vi.fn(),
}));

let count = 0;
const newJob = () => ({ provider: 'fal', id: `job-${++count}`, startedAt: Date.now() });
const image = (data = {}) => ({
  id: 'img',
  type: 'image',
  position: { x: 0, y: 0 },
  data: { model: 'fal-ai/flux/dev', prompt: 'a fox', ...data },
});
const list = (items) => ({
  id: 'list',
  type: 'list',
  position: { x: 0, y: 0 },
  data: { items: items.join('\n') },
});
const edges = [
  { id: 'e', source: 'list', target: 'img', sourceHandle: 'out', targetHandle: 'prompt-in' },
];

/** Run, applying patches to the node the way the app does. */
const run = async (nodes, options = {}) => {
  const target = nodes.find((node) => node.id === 'img');
  const result = await executeWorkflow({
    nodes,
    edges: nodes.length > 1 ? edges : [],
    onNodeDataPatch: (node, patch) => {
      if (node.id === 'img') target.data = { ...target.data, ...patch };
    },
    ...options,
  });
  return { result, node: target };
};

beforeEach(() => {
  vi.mocked(runPreparedRequest).mockReset();
});

it('hands an unfinished job to the next run of the same request, even a forced one', async () => {
  const job = newJob();
  runPreparedRequest.mockImplementationOnce(async (_request, hooks) => {
    expect(hooks.resume).toBeUndefined();
    hooks.onJob(job);
    throw new Error('Lost contact');
  });
  const first = await run([image()]);
  expect(Object.values(first.node.data.pendingJobs)).toEqual([job]);

  runPreparedRequest.mockImplementationOnce(async (_request, hooks) => {
    expect(hooks.resume).toEqual(job);
    hooks.onJob(null);
    return { values: ['https://out'] };
  });
  const second = await run([first.node], { forceNodeIds: ['img'] });
  expect(second.result.success).toBe(true);
  expect(second.node.data.pendingJobs).toBeUndefined();
});

it('starts afresh when the request changed', async () => {
  runPreparedRequest.mockImplementation(async (_request, hooks) => {
    expect(hooks.resume).toBeUndefined();
    hooks.onJob(newJob());
    throw new Error('Lost contact');
  });
  const { node } = await run([image()]);
  await run([{ ...node, data: { ...node.data, prompt: 'a bear' } }]);
  expect(runPreparedRequest).toHaveBeenCalledTimes(2);
});

it('does not take a finished job that undo put back for a new result', async () => {
  let before;
  runPreparedRequest.mockImplementationOnce(async (_request, hooks) => {
    hooks.onJob(newJob());
    before = { ...node.data };
    hooks.onJob(null);
    return { values: ['https://out'] };
  });
  const node = image();
  await run([node]);
  expect(before.pendingJobs).toBeDefined();

  runPreparedRequest.mockImplementationOnce(async (_request, hooks) => {
    expect(hooks.resume).toBeUndefined();
    return { values: ['https://new'] };
  });
  expect((await run([image(before)])).result.success).toBe(true);
});

it('keeps the jobs of all list items that run side by side', async () => {
  const jobs = {};
  runPreparedRequest.mockImplementation(async (request, hooks) => {
    jobs[request.input.prompt] = newJob();
    hooks.onJob(jobs[request.input.prompt]);
    await Promise.resolve();
    if (request.input.prompt === 'two') {
      hooks.onJob(null);
      return { values: ['https://two'] };
    }
    throw new Error('Lost contact');
  });
  const { node } = await run([list(['one', 'two', 'three']), image({ prompt: '' })]);
  expect(Object.values(node.data.pendingJobs)).toEqual(
    expect.arrayContaining([jobs.one, jobs.three])
  );
  expect(Object.keys(node.data.pendingJobs)).toHaveLength(2);

  const resumed = {};
  runPreparedRequest.mockImplementation(async (request, hooks) => {
    resumed[request.input.prompt] = hooks.resume;
    hooks.onJob(null);
    return { values: [`https://${request.input.prompt}`] };
  });
  await run([list(['one', 'two', 'three']), node]);
  expect(resumed.one).toEqual(jobs.one);
  expect(resumed.three).toEqual(jobs.three);
  expect(node.data.pendingJobs).toBeUndefined();
});

it('says so in the run preview', async () => {
  runPreparedRequest.mockImplementation(async (_request, hooks) => {
    hooks.onJob(newJob());
    throw new Error('Lost contact');
  });
  const { node } = await run([image()]);
  const text = JSON.stringify(await previewWorkflow({ nodes: [node], edges: [] }));
  expect(text).toContain('already sent');
});
