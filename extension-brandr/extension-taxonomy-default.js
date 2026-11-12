/** Fallback PROMPTS taxonomy when server has no synced copy. Keep aligned with DEFAULT_LIBRARY_SIDEBAR. */
(function (global) {
  'use strict';

  global.ExtensionTaxonomyDefault = [
    {
      id: 'women',
      label: 'Women',
      children: [
        { id: 'shoes', label: 'Shoes', productTypes: ['All', 'Heels', 'Sandals', 'Flats', 'Sneakers', 'Boots', 'Loafers'], modifiers: [] },
        { id: 'bags', label: 'Bags', productTypes: ['All', 'Shoulder', 'Tote', 'Crossbody', 'Backpack', 'Clutch'], modifiers: [] },
        { id: 'jewellery', label: 'Jewellery', productTypes: ['All', 'Necklaces', 'Rings', 'Bracelets', 'Earrings', 'Watches'], modifiers: [] },
        { id: 'tops', label: 'Tops', productTypes: ['All', 'Blouses', 'Tees', 'Knits', 'Shirts'], modifiers: [] },
        { id: 'dresses', label: 'Dresses', productTypes: ['All', 'Mini', 'Midi', 'Maxi', 'Party'], modifiers: [] },
        { id: 'accessories', label: 'Accessories', productTypes: ['All', 'Belts', 'Hats', 'Scarves', 'Gloves'], modifiers: [] }
      ]
    },
    {
      id: 'men',
      label: 'Men',
      children: [
        { id: 'shoes', label: 'Shoes', productTypes: ['All', 'Sneakers', 'Loafers', 'Formal', 'Boots', 'Sandals'], modifiers: [] },
        { id: 'tops', label: 'Tops', productTypes: ['All', 'Tees', 'Polos', 'Shirts', 'Knits'], modifiers: [] },
        { id: 'bottoms', label: 'Bottoms', productTypes: ['All', 'Jeans', 'Trousers', 'Shorts', 'Joggers'], modifiers: [] },
        { id: 'accessories', label: 'Accessories', productTypes: ['All', 'Belts', 'Watches', 'Wallets', 'Hats'], modifiers: [] }
      ]
    },
    {
      id: 'kids',
      label: 'Kids',
      children: [
        { id: 'shoes', label: 'Shoes', productTypes: ['All', 'Sneakers', 'Sandals', 'Boots'], modifiers: [] },
        { id: 'tops', label: 'Tops', productTypes: ['All', 'Tees', 'Hoodies', 'Sets'], modifiers: [] },
        { id: 'bottoms', label: 'Bottoms', productTypes: ['All', 'Pants', 'Shorts', 'Skirts'], modifiers: [] }
      ]
    },
    {
      id: 'unisex',
      label: 'Unisex',
      children: [
        { id: 'all', label: 'All', productTypes: ['All', 'Basics', 'Outerwear', 'Accessories'], modifiers: [] }
      ]
    },
    {
      id: 'beauty',
      label: 'Beauty',
      children: [
        { id: 'skincare', label: 'Skincare', productTypes: ['All', 'Serums', 'Cleansers', 'Moisturizers'], modifiers: [] },
        { id: 'makeup', label: 'Makeup', productTypes: ['All', 'Face', 'Eyes', 'Lips', 'Tools'], modifiers: [] },
        { id: 'hair', label: 'Hair', productTypes: ['All', 'Styling', 'Care', 'Tools'], modifiers: [] }
      ]
    }
  ];
})(typeof window !== 'undefined' ? window : global);
