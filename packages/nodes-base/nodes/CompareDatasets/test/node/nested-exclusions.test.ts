import { NodeTestHarness } from '@nodes-testing/node-test-harness';
import cloneDeep from 'lodash/cloneDeep';
import type { IDataObject, INode, INodeParameters } from 'n8n-workflow';

import { findMatches } from '../../GenericFunctions';

describe('One-sided nested exclusions', () => {
	const harness = new NodeTestHarness();
	type Report = Record<string, unknown>;
	const node = (
		id: string,
		name: string,
		type: string,
		position: [number, number],
		parameters: INodeParameters,
	): INode => ({ id, name, type, typeVersion: 1, position, parameters });

	const examples = [
		{
			path: 'meta.stats.at',
			meta: { stats: { at: 1 }, 'stats.at': 'paid' },
			different: { stats: {}, 'stats.at': 'paid' },
			skipped: { stats: { at: 1 } },
		},
		{
			path: 'meta[detail].at',
			meta: { detail: { at: 1, keep: 'paid' } },
			different: { detail: { keep: 'paid' } },
			skipped: { detail: { at: 1 } },
		},
		{
			path: 'meta.missing.at',
			meta: { keep: 'paid' },
			different: { keep: 'paid' },
			skipped: undefined,
		},
	];
	for (const owner of ['inputA', 'inputB'] as const) {
		for (const { path, meta, different, skipped } of examples) {
			it(`reports ${path} on ${owner} with and without an unrelated exclusion`, () => {
				const peer = owner === 'inputA' ? 'inputB' : 'inputA';
				for (const skipFields of [path, path + ', metadata.updatedAt']) {
					const withMeta: IDataObject = { id: 1, meta: cloneDeep(meta) };
					const other = { id: 1 };
					const [a, b] = owner === 'inputA' ? [withMeta, other] : [other, withMeta];
					const ports = findMatches(
						[{ json: a }],
						[{ json: b }],
						[{ field1: 'id', field2: 'id' }],
						{ nodeVersion: 2.3, fuzzyCompare: true, resolve: 'includeBoth', skipFields },
					);
					expect(ports.map((items) => items.length)).toEqual([0, 0, 1, 0]);
					expect(ports[2][0].json).toEqual({
						keys: { id: 1 },
						same: { id: 1 },
						different: { meta: { [owner]: different, [peer]: null } },
						...(skipped && { skipped: { meta: { [owner]: skipped, [peer]: {} } } }),
					});
				}
			});
		}
	}
	type ChainedSparseArrayCase = {
		description: string;
		secondSkipFields: string;
		owner: 'inputA' | 'inputB';
	};

	const setupChainedSparseArrayTest = ({
		description,
		secondSkipFields,
		owner,
	}: ChainedSparseArrayCase) => {
		const firstInputA: Report = { id: 1, meta: { tags: ['old'], keep: 'paid' } };
		const firstInputB: Report = { id: 1 };
		const secondInput: Report = { keys: { id: 1 } };
		const firstOwnerIndex = owner === 'inputA' ? 0 : 1;
		const secondOtherIndex = owner === 'inputA' ? 1 : 0;

		const firstTagsExpr = "$('First Compare Datasets').item.json.different.meta.inputA.tags";
		const secondPairedExpr = "$('Second Compare Datasets').item.pairedItem";
		const inspectExpr = [
			'JSON.stringify({',
			'serializedSkipped: JSON.stringify($json.skipped),',
			`serializedOwnerSkipped: JSON.stringify($json.skipped.different.${owner}),`,
			`pairedItems: ${secondPairedExpr}.map((entry) => ({`,
			'item: entry.item,',
			'input: entry.input ?? 0',
			'})),',
			"pairedFirstKeys: $('First Compare Datasets').item.json.keys,",
			"pairedSecondKeys: $('Second Input').item.json.keys,",
			`intermediateTagsLength: ${firstTagsExpr}.length,`,
			`intermediateTagsHasSlotZero: 0 in ${firstTagsExpr},`,
			`intermediateTagsOwnKeys: Object.keys(${firstTagsExpr}),`,
			"intermediateKeep: $('First Compare Datasets').item.json.different.meta.inputA.keep",
			'})',
		].join(' ');

		const pairWithNull = <T>(value: T) => ({
			inputA: owner === 'inputA' ? value : null,
			inputB: owner === 'inputB' ? value : null,
		});
		const ownerDifferent = {
			meta: { inputA: { tags: [undefined], keep: 'paid' }, inputB: null },
		};
		const ownerFirstSkipped = {
			meta: { inputA: { tags: ['old'] }, inputB: {} },
		};
		const ownerSecondSkipped = {
			meta: { inputA: { tags: [undefined] } },
		};
		const expectedSecondDifferent: Report = {
			keys: { 'keys.id': undefined },
			same: { keys: { id: 1 } },
			different: {
				same: pairWithNull({ id: 1 }),
				different: pairWithNull(ownerDifferent),
				skipped: pairWithNull(ownerFirstSkipped),
			},
			skipped: {
				different: {
					inputA: owner === 'inputA' ? ownerSecondSkipped : {},
					inputB: owner === 'inputB' ? ownerSecondSkipped : {},
				},
			},
		};
		const expectedOwnerJson = '{"meta":{"inputA":{"tags":[null]}}}';
		const expectedSerializedSkipped =
			owner === 'inputA'
				? `{"different":{"inputA":${expectedOwnerJson},"inputB":{}}}`
				: `{"different":{"inputA":{},"inputB":${expectedOwnerJson}}}`;

		harness.setupTest({
			description,
			input: {
				workflowData: {
					nodes: [
						node('trigger', 'Manual Trigger', 'n8n-nodes-base.manualTrigger', [0, 150], {}),
						node('first-input-a', 'First Input A', 'n8n-nodes-testing.testData', [200, 0], {
							data: '={{ $json.firstInputA }}',
						}),
						node('first-input-b', 'First Input B', 'n8n-nodes-testing.testData', [200, 150], {
							data: '={{ $json.firstInputB }}',
						}),
						node('second-input', 'Second Input', 'n8n-nodes-testing.testData', [400, 300], {
							data: '={{ $json.secondInput }}',
						}),
						{
							id: 'first-compare',
							name: 'First Compare Datasets',
							type: 'n8n-nodes-base.compareDatasets',
							typeVersion: 2.3,
							position: [400, 75],
							parameters: {
								mergeByFields: { values: [{ field1: 'id', field2: 'id' }] },
								fuzzyCompare: true,
								resolve: 'includeBoth',
								options: { skipFields: 'meta.tags.0' },
							},
						},
						node('first-a-only', 'First A only', 'n8n-nodes-base.noOp', [600, 0], {}),
						node('first-same', 'First Same', 'n8n-nodes-base.noOp', [600, 50], {}),
						node('first-b-only', 'First B only', 'n8n-nodes-base.noOp', [600, 100], {}),
						{
							id: 'second-compare',
							name: 'Second Compare Datasets',
							type: 'n8n-nodes-base.compareDatasets',
							typeVersion: 2.3,
							position: [600, 200],
							parameters: {
								mergeByFields: { values: [{ field1: 'keys.id', field2: 'keys.id' }] },
								fuzzyCompare: true,
								resolve: 'includeBoth',
								options: { skipFields: secondSkipFields },
							},
						},
						node('a-only', 'A only', 'n8n-nodes-base.noOp', [800, 100], {}),
						node('same', 'Same', 'n8n-nodes-base.noOp', [800, 150], {}),
						node('different', 'Different', 'n8n-nodes-base.noOp', [800, 200], {}),
						node('b-only', 'B only', 'n8n-nodes-base.noOp', [800, 250], {}),
						node('serialized', 'Serialized', 'n8n-nodes-testing.testData', [800, 300], {
							data: `={{ ${inspectExpr} }}`,
						}),
					],
					connections: {
						'Manual Trigger': {
							main: [
								[
									{ node: 'First Input A', type: 'main', index: 0 },
									{ node: 'First Input B', type: 'main', index: 0 },
									{ node: 'Second Input', type: 'main', index: 0 },
								],
							],
						},
						'First Input A': {
							main: [[{ node: 'First Compare Datasets', type: 'main', index: 0 }]],
						},
						'First Input B': {
							main: [[{ node: 'First Compare Datasets', type: 'main', index: 1 }]],
						},
						'First Compare Datasets': {
							main: [
								[{ node: 'First A only', type: 'main', index: 0 }],
								[{ node: 'First Same', type: 'main', index: 0 }],
								[{ node: 'Second Compare Datasets', type: 'main', index: firstOwnerIndex }],
								[{ node: 'First B only', type: 'main', index: 0 }],
							],
						},
						'Second Input': {
							main: [[{ node: 'Second Compare Datasets', type: 'main', index: secondOtherIndex }]],
						},
						'Second Compare Datasets': {
							main: [
								[{ node: 'A only', type: 'main', index: 0 }],
								[{ node: 'Same', type: 'main', index: 0 }],
								[
									{ node: 'Different', type: 'main', index: 0 },
									{ node: 'Serialized', type: 'main', index: 0 },
								],
								[{ node: 'B only', type: 'main', index: 0 }],
							],
						},
					},
					settings: { executionOrder: 'v1' },
				},
			},
			trigger: {
				mode: 'trigger',
				input: { json: { firstInputA, firstInputB, secondInput } },
			},
			output: {
				nodeExecutionOrder: [
					'Manual Trigger',
					'First Input A',
					'First Input B',
					'First Compare Datasets',
					'Second Input',
					'Second Compare Datasets',
					'Different',
					'Serialized',
				],
				nodeData: {
					'First Input A': [[{ json: cloneDeep(firstInputA) }]],
					'First Input B': [[{ json: cloneDeep(firstInputB) }]],
					'Second Input': [[{ json: cloneDeep(secondInput) }]],
					Different: [[{ json: expectedSecondDifferent }]],
					Serialized: [
						[
							{
								json: {
									serializedSkipped: expectedSerializedSkipped,
									serializedOwnerSkipped: expectedOwnerJson,
									pairedItems: [
										{ item: 0, input: 0 },
										{ item: 0, input: 1 },
									],
									pairedFirstKeys: { id: 1 },
									pairedSecondKeys: { id: 1 },
									intermediateTagsLength: 1,
									intermediateTagsHasSlotZero: false,
									intermediateTagsOwnKeys: [],
									intermediateKeep: 'paid',
								},
							},
						],
					],
				},
			},
		});
	};

	for (const owner of ['inputA', 'inputB'] as const) {
		for (const count of [1, 2]) {
			setupChainedSparseArrayTest({
				description: `retains the skipped array slot from ${owner} after ${count} exclusion(s)`,
				owner,
				secondSkipFields: Array<string>(count).fill('different.meta.inputA.tags.0').join(', '),
			});
		}
	}
});
