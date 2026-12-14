# Collection of WebMCP tools

This repository contains a suite of developer utilities and demos designed to support the adoption of the WebMCP API.

## Developer Utilities

- [**WebMCP - Model Context Tool Inspector**](https://github.com/beaufortfrancois/model-context-tool-inspector): A Chrome Extension to let web developers inspect web pages to verify if WebMCP tools are correctly exposed, visualize the input schema, and debug connection issues directly within the browser.
- [**WebMCP Evals**](webmcp-evals/): A CLI Tool to evaluate a website's WebMCP tools against an agent (a built-in LLM agent or a Chrome extension agent), with test cases that check whether the agent calls the right tools for each user request.
- [**WebMCP Skills**](webmcp-skills/): A collection of agent skills and testing workflows for designing, role-playing, evaluating, auditing, and implementing WebMCP tools into web applications.
- [**WebMCP Declarative Polyfill**](demos/shared/webmcp-declarative.js): A JavaScript polyfill for the experimental declarative surface of WebMCP: `<form toolname>` tools, `toolautosubmit`, `respondWith()`, and the `:tool-form-active` / `:tool-submit-active` CSS pseudo-classes.

## Demos

- [**A mini-site explainer of WebMCP**](demos/explainer/):
  A side-by-side demo of how AI agents interact with a web page before WebMCP (site scraping)
  and a future where the page declares structured tools with **WebMCP**.
- [**Travel WebMCP Demo (Imperative)**](demos/react-flightsearch/): A React-based flight search application designed to demonstrate WebMCP integration. This project showcases how a web application can expose structured tools to an AI agent or automation layer, allowing it to programmatically interact with the UI (searching flights, applying filters, reading results) via a standardized interface.
- [**Le Petit Bistro (Declarative)**](demos/french-bistro/): A WebMCP simple implementation for a restaurant reservation system. It allows an AI agent to interact directly with a web-based booking form, validating and submitting data on behalf of the user using declarative tool definitions.
- [**WebMCP zaMaker! (Imperative)**](demos/pizza-maker/): A demo where AI agents can control size, style, toppings, and layers to build the perfect pizza using imperative tools.
- [**Mystery Doors (Declarative & Imperative)**](demos/doors/): A simple multi-page demo showcasing WebMCP capabilities using both declarative and imperative approaches.
- [**WebMCP Maze (Imperative)**](demos/webmcp-maze/): A maze escape game where the player navigates entirely by prompting an AI agent in the browser — no keyboard or mouse input.
- [**CineFlow (Imperative)**](demos/ticket-booking/): A movie ticket purchase flow where AI agents can update location, query movies by genre, and select showtimes to start a checkout process.
- [**Order Tracking (Declarative)**](demos/order-tracking/): A simulated e-commerce order tracking and returns system allowing an AI agent to query order history and initiate product returns using declarative tools.
- [**L'Atelier Hotel Chain (Imperative & Declarative)**](demos/hotel-chain/): A high-fidelity hotel booking application designed to showcase the power of WebMCP. This demo illustrates how AI agents can interact with a modern web application through both imperative and declarative tools.
- [**WebMCP Sports (Imperative & Declarative)**](demos/sport-shop-angular/): A modern e-commerce storefront for high-performance sports equipment, built with Angular and Vanilla CSS.
- [**The Morning Ritual (Imperative)**](demos/coffee-shop/): A premium coffee boutique demo showcasing agentic reordering, technical spec analysis, and catalog navigation.
- [**UrbanEstates (Imperative)**](demos/real-estate-map/): A real-estate map application that demonstrates imperative tool registration, allowing an AI agent to interact with property filters and map views.
- [**Luxe Leather (Declarative)**](demos/leather-bag/): A premium e-commerce site for hand-crafted leather bags built with Angular and WebMCP. This demo showcases how an AI agent can interact with a web application to search products, check policies, and manage a shopping cart using declarative tools.
- [**WebMCP Smart Home (Imperative)**](demos/smart-home/): A sleek, interactive dashboard where an AI agent can dynamically reconfigure home control components (e.g., front door cameras, thermostats, smart lights, energy distribution) based on user intents.
- [**WebMCP Page Agent (Imperative)**](demos/page-agent/): A Gemini-powered demo that lets you control any WebMCP-enabled website using simple natural language commands.
- [**Pixel Art Studio (Imperative)**](demos/pixel-art-studio/): A pixel-art drawing board where people and AI agents share the same tools. Agents compose whole scenes in SVG that the studio turns into crisp, palette-matched pixel art, and can manage palettes and layers or replace a selected area with new art.
- [**PROXX Lite (Imperative)**](demos/proxx-lite/): A simplified take on [PROXX](https://github.com/GoogleChromeLabs/proxx) built with Vue, where people and AI agents clear the same board of black holes. Agents read the board as text, reveal and flag cells, and clear around numbers.
- [**Spreadsheet (Imperative)**](demos/spreadsheet/): A full spreadsheet where people and AI agents share 27 tools. Agents type values and formulas like a person, format cells, sort, add conditional formats and charts, and manage sheets, and every change is one undo step that lights up on the sheet.
- [**WebMCP Window Agent (Imperative)**](demos/window-agent/): A Gemini-powered demo that lets you control any WebMCP-enabled website loaded in a separate window (Popup or Document Picture-in-Picture) using simple natural language commands.

Check out our curated list of WebMCP demos in the [Awesome WebMCP List](AWESOME_WEBMCP.md).

## Disclaimer

This is not an officially supported Google product. This project is not
eligible for the [Google Open Source Software Vulnerability Rewards
Program](https://bughunters.google.com/open-source-security).
