# WebMCP zaMaker! | WebMCP Imperative Demo

🚀 Live Demo: https://googlechromelabs.github.io/webmcp-tools/demos/pizza-maker/

This project demonstrates a **WebMCP** implementation for an interactive pizza builder. It allows an AI agent to interact directly with the pizza creation process, such as adding toppings, changing styles, and adjusting sizes by registering custom tools.

It imports the [WebMCP Polyfill](../shared/webmcp-polyfill.js) so that WebMCP is fully simulated in browsers that do not support it yet natively.

To try this demo, check the [requirements](../README.md#requirements).

## 🛠️ How It Works

Unlike declarative forms, this demo uses the `window.toolManager.registerTool` API in `script.js` to expose fine-grained control over the application state to an AI agent.

```javascript
window.toolManager.registerTool({
  name: 'add_topping',
  naturalLanguageProperties: {
    description: 'Add one or more toppings to the pizza',
    inputSchema: {
      type: 'object',
      properties: {
        topping: {
          type: 'string',
          enum: ['🍕', '🍄', '🌿', '🍍', '🫑', '🥓', '🧅', '🫒', '🌽', '🌶️'],
        },
        count: { type: 'integer', minimum: 1 },
      },
      required: ['topping'],
    },
    outputSchema: { type: 'string' },
  },
  execute: ({ topping, count }) => {
    addTopping(topping, size, count);
    return `Added ${count} ${topping} topping(s)`;
  },
});
```

When an AI agent is active, it can:
- **Change Size**: Adjust the pizza size from Small to "Too Large".
- **Set Style**: Switch between Classic, Bianca, BBQ, Pesto, and Wales themes.
- **Manage Layers**: Add or remove sauce and cheese.
- **Add/Remove Toppings**: Place various emoji-based toppings on the pizza with realistic animations.
- **Share**: Generate a shareable URL that encodes the current pizza state.

## ✨ Visual Feedback

The UI includes a specific class `webmcp-supported` that hides the manual controls when a WebMCP-compatible environment is detected, allowing the AI agent to take full control of the "zaMaker" experience.
