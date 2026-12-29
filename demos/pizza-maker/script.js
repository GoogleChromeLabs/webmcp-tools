/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

const pizza = document.getElementById('pizza-container');
const sizeText = document.getElementById('size-text');
let currentStyle = 'Classic';

const sizes = {
  Small: 0.8,
  Medium: 1.0,
  Large: 1.2,
  'Extra Large': 1.8,
};

const styles = {
  Classic: { crust: '#edb44e', sauce: '#d32f2f', cheese: '#ffd54f' },
  Bianca: { crust: '#e6c27b', sauce: '#fff3e0', cheese: '#fff9c4' },
  BBQ: { crust: '#d4a342', sauce: '#5d4037', cheese: '#ffab00' },
  Pesto: { crust: '#c5e1a5', sauce: '#388e3c', cheese: '#f1f8e9' },
  Wales: { crust: '#53d442', sauce: '#d32f2f', cheese: '#ffffff' },
};

const VALID_LAYERS = ['sauce-layer', 'cheese-layer'];
const VALID_TOPPINGS = ['🍕', '🍄', '🌿', '🍍', '🫑', '🥓', '🧅', '🫒', '🌽', '🌶️', '🐑'];
const MAX_TOPPING_COUNT = 50;

function setPizzaStyle(styleName) {
  if (!Object.prototype.hasOwnProperty.call(styles, styleName)) return;
  const style = styles[styleName];
  if (style) {
    currentStyle = styleName;
    document.documentElement.style.setProperty('--crust', style.crust);
    document.documentElement.style.setProperty('--sauce', style.sauce);
    document.documentElement.style.setProperty('--cheese', style.cheese);
    if (styleName === 'Wales') {
      addTopping('🐑', 'Medium', 10);
    }
  }
}

function changeSize(scale, name) {
  pizza.style.transform = `perspective(1000px) rotateX(25deg) scale(${scale})`;
  if (sizeText) sizeText.innerText = name;
}

function toggleLayer(layerId, action = 'toggle') {
  if (!VALID_LAYERS.includes(layerId)) return;
  const layer = document.getElementById(layerId);
  if (!layer) return;
  if (action === 'add') {
    layer.style.display = 'block';
  } else if (action === 'remove') {
    layer.style.display = 'none';
  } else {
    layer.style.display = layer.style.display === 'block' ? 'none' : 'block';
  }
}

function addTopping(emoji, size, count) {
  if (!VALID_TOPPINGS.includes(emoji)) return;

  const sizeName = typeof size === 'string' ? size : size?.innerText;
  const validSize = Object.prototype.hasOwnProperty.call(sizes, sizeName) ? sizeName : 'Medium';
  const safeCount = Math.min(Math.max(Math.floor(Number(count) || 0), 0), MAX_TOPPING_COUNT);

  for (let i = 0; i < safeCount; i++) {
    const topping = document.createElement('div');
    topping.className = 'topping';
    topping.dataset.emoji = emoji;
    topping.dataset.size = validSize;
    const span = document.createElement('span');
    span.textContent = emoji;
    topping.appendChild(span);
    const radius = 170;
    const angle = Math.random() * Math.PI * 2;
    const dist = Math.random() * radius;
    const x = 165 + dist * Math.cos(angle);
    const y = 142 + dist * Math.sin(angle);
    topping.style.left = `${x}px`;
    topping.style.top = `${y}px`;

    const scale = sizes[validSize] || '1.0';
    topping.style.transform = `rotate(${Math.random() * 90 - 45}deg) scale(${scale})`;
    pizza.appendChild(topping);
  }
}

function removeLastTopping() {
  const toppings = document.querySelectorAll('.topping');
  if (toppings.length > 0) toppings[toppings.length - 1].remove();
}

function removeTopping(emoji, all = false) {
  if (!VALID_TOPPINGS.includes(emoji)) return false;
  const toppings = Array.from(document.querySelectorAll('.topping'));
  if (all) {
    let removed = false;
    toppings.forEach((t) => {
      if (t.innerText === emoji) {
        t.remove();
        removed = true;
      }
    });
    return removed;
  } else {
    for (let i = toppings.length - 1; i >= 0; i--) {
      if (toppings[i].innerText === emoji) {
        toppings[i].remove();
        return true;
      }
    }
  }
  return false;
}

function resetPizza() {
  document.querySelectorAll('.topping').forEach((t) => t.remove());
  document.getElementById('sauce-layer').style.display = 'none';
  document.getElementById('cheese-layer').style.display = 'none';
  changeSize(1.0, 'Medium');
  setPizzaStyle('Classic');
}

function getPizzaState() {
  const sauceVisible = document.getElementById('sauce-layer').style.display === 'block';
  const cheeseVisible = document.getElementById('cheese-layer').style.display === 'block';

  const toppingsMap = new Map();
  document.querySelectorAll('.topping').forEach((t) => {
    const emoji = t.dataset.emoji;
    const size = t.dataset.size;
    const key = `${emoji}|${size}`;
    if (!toppingsMap.has(key)) {
      toppingsMap.set(key, { emoji, size, count: 0 });
    }
    toppingsMap.get(key).count++;
  });

  return {
    size: sizeText.innerText,
    style: currentStyle,
    layers: { sauce: sauceVisible, cheese: cheeseVisible },
    toppings: Array.from(toppingsMap.values()),
  };
}

function sharePizza(agentInvoked = false) {
  const state = getPizzaState();
  const jsonString = JSON.stringify(state);
  // Correctly handle Unicode (emojis) with btoa
  const base64 = btoa(encodeURIComponent(jsonString));

  const url = new URL(window.location.href);
  const params = new URLSearchParams(url.search);
  params.set('share', base64);
  url.search = params.toString();
  const shareUrl = url.toString();

  navigator.clipboard
    ?.writeText(shareUrl)
    .then(() => {
      if (!agentInvoked) {
        alert('Link copied to clipboard!');
      }
    })
    .catch((e) => {
      console.warn('Failed to copy share URL to clipboard', e);
    });

  return shareUrl;
}

function loadPizzaStateFromURL() {
  const params = new URLSearchParams(window.location.search);
  const base64 = params.get('share');
  if (!base64) return;

  try {
    const jsonString = decodeURIComponent(atob(base64));
    const state = JSON.parse(jsonString);

    if (state.size && sizes[state.size]) changeSize(sizes[state.size], state.size);
    if (state.style) setPizzaStyle(state.style);
    if (state.layers) {
      if (state.layers.sauce) toggleLayer('sauce-layer', 'add');
      if (state.layers.cheese) toggleLayer('cheese-layer', 'add');
    }
    if (state.toppings) {
      state.toppings.forEach((t) => {
        addTopping(t.emoji, t.size, t.count);
      });
    }
  } catch (e) {
    console.warn('Failed to load pizza state from URL', e);
  }
}

// Load state on startup
loadPizzaStateFromURL();

if (document.modelContext) {
  const urlParams = new URLSearchParams(window.location.search);
  if (!urlParams.has('showButtons')) {
    document.body.classList.add('webmcp-supported');
  }

  const toolOptions = { exposedTo: ["http://localhost:8080", "http://127.0.0.1:8080", "https://chrome.dev"] };

  document.modelContext.registerTool({
    name: 'set_pizza_size',
    description: 'Set the pizza size directly or infer it based on the number of people.',
    inputSchema: {
      type: 'object',
      properties: {
        size: {
          type: 'string',
          enum: ['Small', 'Medium', 'Large', 'Extra Large'],
          description: 'The specific size name.',
        },
        number_of_persons: {
          type: 'number',
          description: 'The number of people eating to help infer the correct size.',
        },
      },
    },
    execute: ({ size, number_of_persons }) => {
      let finalSize = size;

      // Logic to infer size if only number_of_persons is provided
      if (!finalSize && number_of_persons) {
        if (number_of_persons <= 2) finalSize = 'Small';
        else if (number_of_persons <= 4) finalSize = 'Medium';
        else if (number_of_persons <= 6) finalSize = 'Large';
        else finalSize = 'Extra Large';
      }

      if (finalSize && sizes[finalSize]) {
        changeSize(sizes[finalSize], finalSize);
        return `Set pizza size to ${finalSize}${number_of_persons ? ` for ${number_of_persons} people` : ''}.`;
      }

      return `Could not determine a valid size. Please specify a size or number of guests.`;
    },
  }, toolOptions);

  document.modelContext.registerTool({
    name: 'set_pizza_style',
    description: 'Set the style of the pizza (colors/theme)',
    inputSchema: {
      type: 'object',
      properties: {
        style: {
          type: 'string',
          enum: ['Classic', 'Bianca', 'BBQ', 'Pesto', 'Wales'],
          description: 'Pizza color theme/style preset to apply.',
        },
      },
      required: ['style'],
    },
    execute: ({ style }) => {
      if (styles[style]) {
        setPizzaStyle(style);
        return `Changed pizza style to ${style}`;
      }
      return `Invalid style: ${style}`;
    },
  }, toolOptions);

  document.modelContext.registerTool({
    name: 'toggle_layer',
    description: 'Control pizza layers (sauce, cheese). Use "add", "remove", or "toggle".',
    inputSchema: {
      type: 'object',
      properties: {
        layer: {
          type: 'string',
          enum: VALID_LAYERS,
          description: 'Base pizza layer to modify (sauce or cheese).',
        },
        action: {
          type: 'string',
          enum: ['add', 'remove', 'toggle'],
          description: 'Operation to perform on the layer; defaults to toggle.',
        },
      },
      required: ['layer'],
    },
    execute: ({ layer, action }) => {
      if (!VALID_LAYERS.includes(layer)) {
        return `Invalid layer: ${layer}`;
      }
      toggleLayer(layer, action);
      return `Performed ${action || 'toggle'} on layer: ${layer}`;
    },
  }, toolOptions);

  document.modelContext.registerTool({
    name: 'add_topping',
    description: 'Add one or more toppings to the pizza',
    inputSchema: {
      type: 'object',
      properties: {
        topping: {
          type: 'string',
          enum: VALID_TOPPINGS,
          description: 'Name of the topping to add to the pizza.',
        },
        size: {
          type: 'string',
          enum: ['Small', 'Medium', 'Large', 'Extra Large'],
          description: 'Portion size for the added toppings; defaults to Medium.',
        },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_TOPPING_COUNT,
          description: 'Number of toppings to add',
        },
      },
      required: ['topping'],
    },
    execute: ({ topping, size = 'Medium', count = 5 }) => {
      if (!VALID_TOPPINGS.includes(topping)) {
        return `Invalid topping: ${topping}`;
      }
      if (size && !Object.prototype.hasOwnProperty.call(sizes, size)) {
        return `Invalid size: ${size}`;
      }
      const safeCount = Math.min(Math.max(Math.floor(Number(count) || 5), 1), MAX_TOPPING_COUNT);
      addTopping(topping, size, safeCount);
      return `Added ${safeCount} ${topping} topping(s)`;
    },
  }, toolOptions);

  document.modelContext.registerTool({
    name: 'remove_topping',
    description: 'Remove a specific topping from the pizza',
    inputSchema: {
      type: 'object',
      properties: {
        topping: {
          type: 'string',
          enum: VALID_TOPPINGS,
          description: 'Name of the topping to remove from the pizza.',
        },
        all: {
          type: 'boolean',
          description: 'Remove all toppings of this type',
        },
      },
      required: ['topping'],
    },
    execute: ({ topping, all }) => {
      if (!VALID_TOPPINGS.includes(topping)) {
        return `Invalid topping: ${topping}`;
      }
      const removed = removeTopping(topping, all);
      if (all) {
        return removed ? `Removed all ${topping} toppings` : `No ${topping} toppings found`;
      }
      return removed ? `Removed topping: ${topping}` : `Topping ${topping} not found`;
    },
  }, toolOptions);

  document.modelContext.registerTool({
    name: 'manage_pizza',
    description: 'Remove the last added topping or reset the pizza to its default state.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['remove_last', 'reset'],
          description: 'State action to perform: undo the last topping or reset the pizza.',
        },
      },
      required: ['action'],
    },
    execute: ({ action }) => {
      if (action === 'remove_last') {
        removeLastTopping();
        return 'Removed last topping';
      } else if (action === 'reset') {
        resetPizza();
        return 'Reset pizza';
      }
      return 'Unknown action';
    },
  }, toolOptions);

  document.modelContext.registerTool({
    name: 'share_pizza',
    description: 'Get a shareable URL for the current pizza creation',
    execute: () => {
      const url = sharePizza(true);
      return `Share URL: ${url}`;
    },
  }, toolOptions);
}

// Expose functions to global scope for HTML onclick handlers
window.changeSize = changeSize;
window.setPizzaStyle = setPizzaStyle;
window.toggleLayer = toggleLayer;
window.addTopping = addTopping;
window.removeLastTopping = removeLastTopping;
window.resetPizza = resetPizza;
window.sharePizza = sharePizza;
