/**
 * qBittorrent Test Script
 *
 * Tests the qBittorrent connection and displays basic information
 * about the client and active torrents.
 *
 * Usage: npm run test:qbit
 */

import { QBittorrentService } from '../src/services/qbittorrent';
import { initLogger } from '../src/utils/logger';

async function testQBittorrent() {
  // Initialize logger for test output
  initLogger({
    logLevel: 'info',
    logFile: '',
  });

  console.log('='.repeat(60));
  console.log('qBittorrent Test Script');
  console.log('='.repeat(60));
  console.log('');

  try {
    // Create qBittorrent service instance
    const qbittorrent = new QBittorrentService();

    console.log('Testing connection to qBittorrent...');
    console.log('');

    // Test connection
    const connected = await qbittorrent.testConnection();

    if (connected) {
      console.log('✅ qBittorrent connection successful!');
      console.log('');
      console.log('-'.repeat(60));
      console.log('Connection test passed. qBittorrent is ready to use.');
    } else {
      console.log('❌ qBittorrent connection failed!');
      process.exit(1);
    }

  } catch (error) {
    console.error('');
    console.error('❌ qBittorrent Test Failed:');
    console.error(error);
    console.error('');
    console.error('Troubleshooting:');
    console.error('1. Check if qBittorrent Web UI is accessible');
    console.error('2. Verify QBITTORRENT_BASE_URL in .env file (e.g., http://192.168.1.100:8080)');
    console.error('3. Verify QBITTORRENT_USERNAME and QBITTORRENT_PASSWORD in .env');
    console.error('4. Check qBittorrent Web UI settings: Tools > Options > Web UI');
    console.error('   - Enable Web UI');
    console.error('   - Check port number');
    console.error('   - Disable "Use UPnP / NAT-PMP port forwarding from my router" if having issues');
    process.exit(1);
  }

  console.log('');
  console.log('='.repeat(60));
}

// Run the test
testQBittorrent();
