import cloneDeep from 'lodash/cloneDeep';
import difference from 'lodash/difference';
import get from 'lodash/get';
import has from 'lodash/has';
import intersection from 'lodash/intersection';
import isEmpty from 'lodash/isEmpty';
import omit from 'lodash/omit';
import set from 'lodash/set';
import toPath from 'lodash/toPath';
import union from 'lodash/union';
import unset from 'lodash/unset';
import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { UserError } from '@n8n/errors';

import { fuzzyCompare, preparePairedItemDataArray } from '@utils/utilities';

type PairToMatch = {
	field1: string;
	field2: string;
};

type EntryMatches = {
	entry: INodeExecutionData;
	matches: INodeExecutionData[];
};

type CompareFunction = <T, U>(a: T, b: U) => boolean;

const processNullishValueFunction = (version: number) => {
	if (version >= 2) {
		return <T>(value: T) => (value === undefined ? null : value);
	}
	return <T>(value: T) => value || null;
};

// A skip field can remove a top-level literal key, not a path into the key.
// The ordered cleanup consumes each literal once. Resolve each exclusion on
// one side so a later spelling of a consumed literal becomes a path.
function resolveSkipPaths(json: IDataObject, skipFields: string[]): string[][] {
	const consumedLiterals = new Set<string>();

	return skipFields.map((field) => {
		const isLiteral =
			!consumedLiterals.has(field) && Object.prototype.hasOwnProperty.call(json, field);
		const path = isLiteral ? [field] : toPath(field);

		if (path.length === 1) {
			const [literalKey] = path;
			if (
				!consumedLiterals.has(literalKey) &&
				Object.prototype.hasOwnProperty.call(json, literalKey)
			) {
				consumedLiterals.add(literalKey);
			}
		}

		return path;
	});
}

type SideSkipStep = {
	field: string;
	path: string[] | undefined;
};

const isSamePath = (a: string[], b: string[]) =>
	a.length === b.length && a.every((segment, index) => segment === b[index]);

const isProperPrefix = (prefix: string[], path: string[]) =>
	prefix.length < path.length && prefix.every((segment, index) => segment === path[index]);

const hasAncestorCapture = (captured: Map<string, string[]>, path: string[]) => {
	for (const capturedPath of captured.values()) {
		if (isProperPrefix(capturedPath, path)) return true;
	}

	return false;
};

const isCoveredByCapture = (captured: Map<string, string[]>, path: string[]) => {
	for (const capturedPath of captured.values()) {
		if (isSamePath(capturedPath, path) || isProperPrefix(capturedPath, path)) return true;
	}

	return false;
};

// Lodash `has` returns true for an unset index inside the array length.
// Check the own property on an array parent to detect a removed element.
const hasOwnPath = (value: unknown, path: string[]): boolean => {
	if (!has(value, path)) return false;

	const parent = path.length === 1 ? value : get(value, path.slice(0, -1));
	if (Array.isArray(parent)) {
		return Object.prototype.hasOwnProperty.call(parent, path[path.length - 1]);
	}

	return true;
};

// Copy only the containers along `path` so a repeated exclusion tracks its own
// removal without cloning unrelated fields.
function clonePathSpine(value: unknown, path: string[], depth = 0): unknown {
	if (depth >= path.length || value === null || typeof value !== 'object') {
		return value;
	}

	const segment = path[depth];
	let copy: object;
	if (Array.isArray(value)) {
		const arrayCopy: unknown[] = [];
		arrayCopy.length = value.length;
		copy = arrayCopy;
	} else {
		copy = {};
	}

	if (
		(!Array.isArray(value) || segment !== 'length') &&
		Object.prototype.hasOwnProperty.call(value, segment)
	) {
		Object.defineProperty(copy, segment, {
			value: clonePathSpine(get(value, [segment]), path, depth + 1),
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}

	return copy;
}

// Check a single exclusion on the pre-removal side copy. Give a repeated
// spelling a spine copy along its path so it removes only its own capture.
// Another spelling of the same path or a captured parent keeps the value in
// Skipped.
function applyOneSidedSkips(
	originalSide: IDataObject[string],
	workingSide: IDataObject[string],
	steps: SideSkipStep[],
): IDataObject {
	const sideSkipped: IDataObject = {};
	if (workingSide === null || typeof workingSide !== 'object') {
		return sideSkipped;
	}

	const fieldCounts = new Map<string, number>();
	for (const { field, path } of steps) {
		if (path !== undefined) {
			fieldCounts.set(field, (fieldCounts.get(field) ?? 0) + 1);
		}
	}

	const fieldInputs = new Map<string, unknown>();
	const captured = new Map<string, string[]>();

	for (const { field, path } of steps) {
		if (path === undefined) continue;

		let hasPath: boolean;
		if ((fieldCounts.get(field) ?? 0) > 1) {
			if (!fieldInputs.has(field)) {
				fieldInputs.set(field, clonePathSpine(originalSide, path));
			}
			const fieldInput = fieldInputs.get(field);
			hasPath = hasOwnPath(fieldInput, path);
			if (hasPath) {
				unset(fieldInput, path);
			}
		} else {
			hasPath = hasOwnPath(originalSide, path);
		}

		if (hasPath) {
			if (!isCoveredByCapture(captured, path)) {
				set(sideSkipped, path, cloneDeep(get(originalSide, path)));
			}
			captured.set(field, path);
		} else if (captured.has(field)) {
			captured.delete(field);
			if (!isCoveredByCapture(captured, path)) {
				unset(sideSkipped, path);
				for (const otherPath of captured.values()) {
					if (isProperPrefix(path, otherPath) && !hasAncestorCapture(captured, otherPath)) {
						set(sideSkipped, otherPath, cloneDeep(get(originalSide, otherPath)));
					}
				}
			}
		}

		unset(workingSide, path);
	}

	return sideSkipped;
}

// Return the skip fields whose exclusion reaches a scalar value at `key`.
function getScalarPathSkipFields(
	json: IDataObject,
	value: unknown,
	skipFields: string[],
	key: string,
): Set<string> {
	const fields = new Set<string>();

	resolveSkipPaths(json, skipFields).forEach((path, index) => {
		if (path.length > 1 && path[0] === key && typeof value !== 'object') {
			fields.add(skipFields[index]);
		}
	});

	return fields;
}

function compareItems(
	item1: INodeExecutionData,
	item2: INodeExecutionData,
	fieldsToMatch: PairToMatch[],
	options: IDataObject,
	skipFields: string[],
	isEntriesEqual: CompareFunction,
) {
	const keys = {} as IDataObject;
	fieldsToMatch.forEach((field) => {
		keys[field.field1] = item1.json[field.field1];
	});

	const keys1 = Object.keys(item1.json);
	const keys2 = Object.keys(item2.json);
	const allUniqueKeys = union(keys1, keys2);

	let keysToCompare;
	if (options.fuzzyCompare && (options.nodeVersion as number) >= 2.1) {
		keysToCompare = allUniqueKeys;
	} else {
		keysToCompare = intersection(keys1, keys2);
	}

	const same = keysToCompare.reduce((acc, key) => {
		if (isEntriesEqual(item1.json[key], item2.json[key])) {
			acc[key] = item1.json[key];
		}
		return acc;
	}, {} as IDataObject);

	const sameKeys = Object.keys(same);
	const differentKeys = difference(allUniqueKeys, sameKeys);

	const different: IDataObject = {};
	const skipped: IDataObject = {};

	differentKeys.forEach((key, i) => {
		const processNullishValue = processNullishValueFunction(options.nodeVersion as number);

		switch (options.resolve) {
			case 'preferInput1':
				different[key] = processNullishValue(item1.json[key]);
				break;
			case 'preferInput2':
				different[key] = processNullishValue(item2.json[key]);
				break;
			default:
				let input1 = processNullishValue(item1.json[key]);
				let input2 = processNullishValue(item2.json[key]);

				let [firstInputName, secondInputName] = ['input1', 'input2'];
				if ((options.nodeVersion as number) >= 2) {
					[firstInputName, secondInputName] = ['inputA', 'inputB'];
				}

				if (
					(options.nodeVersion as number) >= 2.1 &&
					!options.disableDotNotation &&
					!skipFields.some((field) => field === key)
				) {
					let skippedFieldsWithDotNotation = skipFields.filter(
						(field) => field.startsWith(key) && field.includes('.'),
					);

					input1 = cloneDeep(input1);
					input2 = cloneDeep(input2);

					if (
						skippedFieldsWithDotNotation.length &&
						(typeof input1 !== 'object' || typeof input2 !== 'object')
					) {
						// Version 2.3 fuzzy comparison can reach this check with a skip
						// field that only shares a text prefix with a one-sided key, or
						// that a side owns as a literal key. Such a field is not a child
						// of the key, so it must not raise the scalar-parent error.
						if (
							(options.nodeVersion as number) === 2.3 &&
							options.fuzzyCompare &&
							Object.prototype.hasOwnProperty.call(item1.json, key) !==
								Object.prototype.hasOwnProperty.call(item2.json, key)
						) {
							const keyIsInInput1 = Object.prototype.hasOwnProperty.call(item1.json, key);
							const scalarOwnerValue = keyIsInInput1 ? input1 : input2;

							// Only the key owner can hold the scalar. Track its literal
							// ownership through the ordered exclusions.
							if (typeof scalarOwnerValue !== 'object') {
								const scalarPathFields = getScalarPathSkipFields(
									keyIsInInput1 ? item1.json : item2.json,
									scalarOwnerValue,
									skipFields,
									key,
								);

								skippedFieldsWithDotNotation = skippedFieldsWithDotNotation.filter((field) =>
									scalarPathFields.has(field),
								);
							}
						}

						if (skippedFieldsWithDotNotation.length) {
							throw new UserError(
								`The field \'${key}\' in item ${i} is not an object. It is not possible to use dot notation.`,
								{ level: 'warning' },
							);
						}
					}

					// Version 2.3 fuzzy comparison can report a one-sided key whose skip
					// path sits beside a literal key with the same spelling, or beside an
					// exclusion that only shares a text prefix with the key. Resolve each
					// exclusion on each side against the ordered record state, and apply
					// only paths whose resolved parent is `key`.
					const oneSidedNestedPaths =
						(options.nodeVersion as number) === 2.3 &&
						options.fuzzyCompare === true &&
						skippedFieldsWithDotNotation.length > 0 &&
						Object.prototype.hasOwnProperty.call(item1.json, key) !==
							Object.prototype.hasOwnProperty.call(item2.json, key);

					if (oneSidedNestedPaths) {
						const firstPaths = resolveSkipPaths(item1.json, skipFields);
						const secondPaths = resolveSkipPaths(item2.json, skipFields);
						const dotNotationFields = new Set(skippedFieldsWithDotNotation);
						const selectedFields = skipFields
							.map((field, index) => ({ field, index }))
							.filter(({ field }) => dotNotationFields.has(field));
						const relativePaths = selectedFields.map(({ field, index }) => {
							const first = firstPaths[index];
							const second = secondPaths[index];
							return {
								field,
								first: first.length > 1 && first[0] === key ? first.slice(1) : undefined,
								second: second.length > 1 && second[0] === key ? second.slice(1) : undefined,
							};
						});
						// Keep one pre-removal copy per side so sparse arrays match the
						// deep-cloned input without cloning per exclusion.
						const firstOriginal = input1;
						const secondOriginal = input2;
						const hasSkippedPath = relativePaths.some(
							({ first, second }) =>
								(first !== undefined && hasOwnPath(firstOriginal, first)) ||
								(second !== undefined && hasOwnPath(secondOriginal, second)),
						);

						if (hasSkippedPath) {
							input1 = cloneDeep(firstOriginal);
							input2 = cloneDeep(secondOriginal);
							const firstSkipped = applyOneSidedSkips(
								firstOriginal,
								input1,
								relativePaths.map(({ field, first }) => ({ field, path: first })),
							);
							const secondSkipped = applyOneSidedSkips(
								secondOriginal,
								input2,
								relativePaths.map(({ field, second }) => ({ field, path: second })),
							);

							skipped[key] = {
								[firstInputName]: firstSkipped,
								[secondInputName]: secondSkipped,
							};
						}

						skippedFieldsWithDotNotation = [];
					}

					if (skipped[key] === undefined && skippedFieldsWithDotNotation.length) {
						skipped[key] = { [firstInputName]: {}, [secondInputName]: {} };
					}

					for (const skippedField of skippedFieldsWithDotNotation) {
						const nestedField = skippedField.replace(`${key}.`, '');
						set(
							(skipped[key] as IDataObject)[firstInputName] as IDataObject,
							nestedField,
							get(input1, nestedField),
						);
						set(
							(skipped[key] as IDataObject)[secondInputName] as IDataObject,
							nestedField,
							get(input2, nestedField),
						);

						unset(input1, nestedField);
						unset(input2, nestedField);
					}

					different[key] = { [firstInputName]: input1, [secondInputName]: input2 };
				} else {
					if (skipFields.includes(key)) {
						skipped[key] = { [firstInputName]: input1, [secondInputName]: input2 };
					} else {
						different[key] = { [firstInputName]: input1, [secondInputName]: input2 };
					}
				}
		}
	});

	return {
		json: { keys, same, different, ...(!isEmpty(skipped) && { skipped }) },
		pairedItem: [
			...preparePairedItemDataArray(item1.pairedItem),
			...preparePairedItemDataArray(item2.pairedItem),
		],
	} as INodeExecutionData;
}

function combineItems(
	item1: INodeExecutionData,
	item2: INodeExecutionData,
	prefer: string,
	except: string,
	disableDotNotation: boolean,
) {
	let exceptFields: string[];
	const [entry, match] = prefer === 'input1' ? [item1, item2] : [item2, item1];

	if (except && Array.isArray(except) && except.length) {
		exceptFields = except;
	} else {
		exceptFields = except ? except.split(',').map((field) => field.trim()) : [];
	}

	exceptFields.forEach((field) => {
		if (disableDotNotation) {
			entry.json[field] = match.json[field];
		} else {
			const value = get(match.json, field) ?? null;
			set(entry, ['json', field], value);
		}
	});

	return entry;
}

function findAllMatches(
	data: INodeExecutionData[],
	lookup: IDataObject,
	disableDotNotation: boolean,
	isEntriesEqual: CompareFunction,
) {
	return data.reduce((acc, entry2, i) => {
		if (entry2 === undefined) return acc;

		for (const key of Object.keys(lookup)) {
			const excpectedValue = lookup[key];
			let entry2FieldValue;

			if (disableDotNotation) {
				entry2FieldValue = entry2.json[key];
			} else {
				entry2FieldValue = get(entry2.json, key);
			}

			if (!isEntriesEqual(excpectedValue, entry2FieldValue)) {
				return acc;
			}
		}

		return acc.concat({
			entry: entry2,
			index: i,
		});
	}, [] as IDataObject[]);
}

function findFirstMatch(
	data: INodeExecutionData[],
	lookup: IDataObject,
	disableDotNotation: boolean,
	isEntriesEqual: CompareFunction,
) {
	const index = data.findIndex((entry2) => {
		if (entry2 === undefined) return false;

		for (const key of Object.keys(lookup)) {
			const excpectedValue = lookup[key];
			let entry2FieldValue;

			if (disableDotNotation) {
				entry2FieldValue = entry2.json[key];
			} else {
				entry2FieldValue = get(entry2.json, key);
			}

			if (!isEntriesEqual(excpectedValue, entry2FieldValue)) {
				return false;
			}
		}

		return true;
	});
	if (index === -1) return [];

	return [{ entry: data[index], index }];
}

export function findMatches(
	input1: INodeExecutionData[],
	input2: INodeExecutionData[],
	fieldsToMatch: PairToMatch[],
	options: IDataObject,
) {
	const data1 = [...input1];
	const data2 = [...input2];

	const isEntriesEqual = fuzzyCompare(
		options.fuzzyCompare as boolean,
		options.nodeVersion as number,
	);
	const disableDotNotation = (options.disableDotNotation as boolean) || false;
	const multipleMatches = (options.multipleMatches as string) || 'first';
	const skipFields = ((options.skipFields as string) || '').split(',').map((field) => field.trim());

	if (disableDotNotation && skipFields.some((field) => field.includes('.'))) {
		const fieldToSkip = skipFields.find((field) => field.includes('.'));
		const msg = `Dot notation is disabled, but field to skip comparing '${fieldToSkip}' contains dot`;
		throw new UserError(msg, { level: 'warning' });
	}

	const filteredData = {
		matched: [] as EntryMatches[],
		unmatched1: [] as INodeExecutionData[],
		unmatched2: [] as INodeExecutionData[],
	};

	const matchedInInput2 = new Set<number>();

	matchesLoop: for (const entry of data1) {
		const lookup: IDataObject = {};

		fieldsToMatch.forEach((matchCase) => {
			let valueToCompare;
			if (disableDotNotation) {
				valueToCompare = entry.json[matchCase.field1];
			} else {
				valueToCompare = get(entry.json, matchCase.field1);
			}
			lookup[matchCase.field2] = valueToCompare;
		});

		for (const fieldValue of Object.values(lookup)) {
			if (fieldValue === undefined) {
				filteredData.unmatched1.push(entry);
				continue matchesLoop;
			}
		}

		const foundedMatches =
			multipleMatches === 'all'
				? findAllMatches(data2, lookup, disableDotNotation, isEntriesEqual)
				: findFirstMatch(data2, lookup, disableDotNotation, isEntriesEqual);

		const matches = foundedMatches.map((match) => match.entry) as INodeExecutionData[];
		foundedMatches.map((match) => matchedInInput2.add(match.index as number));

		if (matches.length) {
			filteredData.matched.push({ entry, matches });
		} else {
			filteredData.unmatched1.push(entry);
		}
	}

	data2.forEach((entry, i) => {
		if (!matchedInInput2.has(i)) {
			filteredData.unmatched2.push(entry);
		}
	});

	const same: INodeExecutionData[] = [];
	const different: INodeExecutionData[] = [];

	filteredData.matched.forEach((entryMatches) => {
		let entryCopy: INodeExecutionData | undefined;

		entryMatches.matches.forEach((match) => {
			let entryFromInput1 = entryMatches.entry.json;
			let entryFromInput2 = match.json;

			if (skipFields.length) {
				if (disableDotNotation || !skipFields.some((field) => field.includes('.'))) {
					entryFromInput1 = omit(entryFromInput1, skipFields);
					entryFromInput2 = omit(entryFromInput2, skipFields);
				} else {
					entryFromInput1 = cloneDeep(entryFromInput1);
					entryFromInput2 = cloneDeep(entryFromInput2);

					skipFields.forEach((field) => {
						unset(entryFromInput1, field);
						unset(entryFromInput2, field);
					});
				}
			}

			let isItemsEqual = true;
			if (options.fuzzyCompare) {
				// Version 2.3 compares every field from both inputs so that a field
				// present in only one input is treated the same in both input orders.
				// Every other version keeps its published routing.
				const keysToCompare =
					(options.nodeVersion as number) === 2.3
						? union(Object.keys(entryFromInput1), Object.keys(entryFromInput2))
						: Object.keys(entryFromInput1);
				for (const key of keysToCompare) {
					if (!isEntriesEqual(entryFromInput1[key], entryFromInput2[key])) {
						isItemsEqual = false;
						break;
					}
				}
			} else {
				isItemsEqual = isEntriesEqual(entryFromInput1, entryFromInput2);
			}

			if (isItemsEqual) {
				if (!entryCopy) {
					if (options.fuzzyCompare && options.resolve === 'preferInput2') {
						entryCopy = match;
					} else {
						entryCopy = entryMatches.entry;
					}
				}
			} else {
				switch (options.resolve) {
					case 'preferInput1':
						different.push(entryMatches.entry);
						break;
					case 'preferInput2':
						different.push(match);
						break;
					case 'mix':
						different.push(
							combineItems(
								entryMatches.entry,
								match,
								options.preferWhenMix as string,
								options.exceptWhenMix as string,
								disableDotNotation,
							),
						);
						break;
					default:
						different.push(
							compareItems(
								entryMatches.entry,
								match,
								fieldsToMatch,
								options,
								skipFields,
								isEntriesEqual,
							),
						);
				}
			}
		});
		if (!isEmpty(entryCopy)) {
			same.push(entryCopy);
		}
	});

	return [filteredData.unmatched1, same, different, filteredData.unmatched2];
}

export function checkMatchFieldsInput(data: IDataObject[]) {
	if (data.length === 1 && data[0].field1 === '' && data[0].field2 === '') {
		throw new UserError(
			'You need to define at least one pair of fields in "Fields to Match" to match on',
			{ level: 'warning' },
		);
	}
	for (const [index, pair] of data.entries()) {
		if (pair.field1 === '' || pair.field2 === '') {
			throw new UserError(
				`You need to define both fields in "Fields to Match" for pair ${index + 1},
				 field 1 = '${pair.field1}'
				 field 2 = '${pair.field2}'`,
				{ level: 'warning' },
			);
		}
	}
	return data as PairToMatch[];
}

export function checkInput(input: INodeExecutionData[]) {
	if (!input) return [];
	if (input.some((item) => isEmpty(item.json))) {
		input = input.filter((item) => !isEmpty(item.json));
	}
	return input;
}

export function checkInputAndThrowError(
	input: INodeExecutionData[],
	fields: string[],
	disableDotNotation: boolean,
	inputLabel: string,
) {
	if (input.some((item) => isEmpty(item.json))) {
		input = input.filter((item) => !isEmpty(item.json));
	}
	if (input.length === 0) {
		return input;
	}
	for (const field of fields) {
		const isPresent = (input || []).some((entry) => {
			if (disableDotNotation) {
				return entry.json.hasOwnProperty(field);
			}
			return get(entry.json, field, undefined) !== undefined;
		});
		if (!isPresent) {
			throw new UserError(`Field '${field}' is not present in any of items in '${inputLabel}'`, {
				level: 'warning',
			});
		}
	}
	return input;
}
