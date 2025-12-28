"use strict";
/**
 * Test IP Checker
 *
 * This script tests the IP fetching functionality standalone
 * without running the full application.
 */
Object.defineProperty(exports, "__esModule", { value: true });
const ip_checker_1 = require("../src/services/ip-checker");
console.log('IP Checker Test\n');
console.log('This will test fetching your external IP from multiple services.\n');
(0, ip_checker_1.testIPFetching)()
    .then(() => {
    console.log('Test completed!');
    process.exit(0);
})
    .catch((error) => {
    console.error('Test failed:', error);
    process.exit(1);
});
