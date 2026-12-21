// Intentional negative control for B01, never register in the product's test suite.
import test from 'node:test';
import assert from 'node:assert/strict';
test('known failing precision assertion',()=>assert.equal('0.010','-0.010'));
