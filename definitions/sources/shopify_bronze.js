// Declares the bronze tables written by the separate shopify-to-bq pipeline.
// Dataform reads these. It never writes to them.
const { current } = require("includes/clients.js");

["shopify_Customers", "shopify_Orders", "shopify_Products"].forEach((name) =>
  declare({ schema: current.bronzeDataset, name })
);
