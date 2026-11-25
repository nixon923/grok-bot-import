/**
 * Review colour swatches: cleaned names must still find generated / supplier thumbs.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { generatedUrlForOption } from '../server/importv2/pipeline.js';
import { swatchUrlForColour, normColour } from '../server/importv2/colourMatch.js';
import { setColourVariantImage } from '../server/importv2/variantEdit.js';

describe('swatchUrlForColour', () => {
  it('links cleaned chip names to generated thumbs via renames (Army Green → Green, Beige → Cream)', () => {
    const payload = {
      _cleanedColours: ['Black', 'Green', 'Light Grey', 'Cream'],
      _colourRenames: { 'Army Green': 'Green', Beige: 'Cream', 'Light Gray': 'Light Grey' },
      shopifyOptions: [{
        name: 'Color',
        values: [
          { name: 'Black', value: 'Black', imageUrl: '/m/black' },
          { name: 'Army Green', value: 'Army Green', imageUrl: '/m/green' },
          { name: 'Light Gray', value: 'Light Gray', imageUrl: '/m/grey' },
          { name: 'Beige', value: 'Beige', imageUrl: '/m/cream' },
        ],
      }],
      generated_images: [
        { url: '/m/black', colour: 'Black' },
        { url: '/m/green', colour: 'Green' },
        { url: '/m/grey', colour: 'Light Grey' },
        { url: '/m/cream', colour: 'Cream' },
      ],
    };
    assert.equal(swatchUrlForColour('Black', payload), '/m/black');
    assert.equal(swatchUrlForColour('Green', payload), '/m/green');
    assert.equal(swatchUrlForColour('Light Grey', payload), '/m/grey');
    assert.equal(swatchUrlForColour('Cream', payload), '/m/cream');
  });

  it('matches Light Grey to a Light Gray generated image without a rename', () => {
    const payload = {
      generated_images: [{ url: '/m/grey', colour: 'Light Gray' }],
    };
    assert.equal(swatchUrlForColour('Light Grey', payload), '/m/grey');
    assert.equal(generatedUrlForOption('Light Grey', payload.generated_images), '/m/grey');
  });

  it('falls back to image_pipeline.variantImages keys', () => {
    const payload = {
      _colourRenames: { Coffee: 'Brown' },
      image_pipeline: {
        variantImages: { Coffee: '/m/brown' },
        gallery: [{ id: 'b', url: '/m/brown' }],
      },
    };
    assert.equal(swatchUrlForColour('Brown', payload), '/m/brown');
  });

  it('unifies grey and gray spelling', () => {
    assert.equal(normColour('Light Grey'), 'light gray');
    assert.equal(normColour('Light Gray'), 'light gray');
  });
});

describe('setColourVariantImage', () => {
  it('writes the URL onto option values, variantImages aliases, and matching combos', () => {
    const payload = {
      _colourRenames: { 'Army Green': 'Green' },
      _cleanedColours: ['Green'],
      shopifyOptions: [{
        name: 'Color',
        values: [{ name: 'Army Green', value: 'Army Green' }],
      }, {
        name: 'Size',
        values: [{ name: 'M', value: 'M' }],
      }],
      variantCombinations: [
        { skuId: '1', optionValues: ['Army Green', 'M'], label: 'Army Green / M' },
      ],
    };
    const result = setColourVariantImage(payload, { colour: 'Green', imageUrl: '/m/green.jpg' });
    assert.equal(result.ok, true);
    assert.equal(payload.image_pipeline.variantImages.Green, '/m/green.jpg');
    assert.equal(payload.image_pipeline.variantImages['Army Green'], '/m/green.jpg');
    assert.equal(payload.shopifyOptions[0].values[0].imageUrl, '/m/green.jpg');
    assert.equal(payload.variantCombinations[0].imageUrl, '/m/green.jpg');
    payload.image_pipeline.gallery = [{ id: 'g', url: '/m/green.jpg' }];
    assert.equal(swatchUrlForColour('Green', payload), '/m/green.jpg');
  });
});
