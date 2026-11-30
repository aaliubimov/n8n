import { NodeTestHarness } from '@nodes-testing/node-test-harness';
import type { IDataObject } from 'n8n-workflow';

describe('Test Compare Datasets Node', () => {
	const harness = new NodeTestHarness();
	harness.setupTests();

	const cases = [
		{ owner: 'A', status: 'paid', port: 'Different' },
		{ owner: 'B', status: 'paid', port: 'Different' },
		{ owner: 'A', status: '', port: 'Same' },
		{ owner: 'B', status: '', port: 'Same' },
		{ owner: 'B', status: 'paid', port: 'Same', version: 2.2 },
		{ owner: 'B', status: 'paid', port: 'Different', fuzzy: false },
		{ owner: 'B', status: 'paid', port: 'Different', skip: 'statusMeta.updatedAt' },
		{ owner: 'B', status: 'paid', port: 'Different', skip: 'status.at' },
	];

	for (const { owner, status, port, version = 2.3, fuzzy = true, skip = '' } of cases) {
		const workflow = harness.readWorkflowJSON('../fixtures/fuzzy-status.workflow.json');
		const compare = workflow.nodes.find((node) => node.name === 'Compare Datasets')!;
		compare.typeVersion = version;
		compare.parameters.fuzzyCompare = fuzzy;
		compare.parameters.options = { skipFields: skip };

		const shared: IDataObject = { id: 1 };
		if (skip === 'statusMeta.updatedAt') shared.statusMeta = { updatedAt: 1 };
		if (skip === 'status.at') shared['status.at'] = 7;
		const inputA: IDataObject = owner === 'A' ? { ...shared, status } : { ...shared };
		const inputB: IDataObject = owner === 'B' ? { ...shared, status } : { ...shared };
		const expected =
			port === 'Same'
				? inputA
				: {
						keys: { id: 1 },
						same: shared,
						different: { status: { inputA: inputA.status ?? null, inputB: inputB.status ?? null } },
					};
		harness.setupTest({
			description: `v${version} fuzzy=${fuzzy}: status=${JSON.stringify(status)} on ${owner}, skip=${skip} reaches ${port}`,
			input: { workflowData: workflow },
			trigger: { mode: 'trigger', input: { json: { inputA, inputB } } },
			output: {
				nodeExecutionOrder: ['Manual Trigger', 'Input A', 'Input B', 'Compare Datasets', port],
				nodeData: { [port]: [[{ json: expected }]] },
			},
		});
	}
});
