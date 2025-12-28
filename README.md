# IP Monitor with Telegram Bot

A Node.js application that monitors your home server's external dynamic IP address and sends Telegram notifications when it changes.

## Features

- Monitors external IP address every 5 minutes
- Sends automatic Telegram notifications on IP changes
- Interactive Telegram bot commands to query current IP
- Complete IP change history with timestamps
- Runs as a systemd service with auto-restart
- TypeScript for type safety
- Comprehensive error handling and logging

## Prerequisites

- Node.js 20+
- npm or yarn
- Linux system with systemd
- Telegram account

## Installation

### 1. Clone the repository

```bash
git clone https://github.com/MishkaZi/ip-telegram-monitor.git
cd ip-telegram-monitor
```

### 2. Install dependencies

```bash
npm install
```

### 3. Create environment file

```bash
cp .env.example .env
```

### 4. Get your Telegram Chat ID

Run the helper script:

```bash
npm run get-chat-id
```

Then send `/start` to your bot on Telegram. The script will log your chat ID.

### 5. Configure environment variables

Edit `.env` and add your `TELEGRAM_CHAT_ID`.

### 6. Build the project

```bash
npm run build
```

## Development

Run in development mode with hot reload:

```bash
npm run dev
```

Test IP checker independently:

```bash
npm run test:ip
```

## Production Deployment

### 1. Build the project

```bash
npm run build
```

### 2. Create systemd service

Create `/etc/systemd/system/ip-monitor.service`:

```ini
[Unit]
Description=IP Address Monitor with Telegram Notifications
After=network-online.target

[Service]
Type=simple
User=claude-user
Group=claude-user
WorkingDirectory=/srv/apps/ip-monitor
Environment=NODE_ENV=production
EnvironmentFile=/srv/apps/ip-monitor/.env
ExecStart=/usr/bin/node /srv/apps/ip-monitor/dist/index.js
Restart=always
RestartSec=10s
StandardOutput=journal
StandardError=journal

NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/apps/ip-monitor/data /srv/apps/ip-monitor/logs

[Install]
WantedBy=multi-user.target
```

### 3. Start and enable service

```bash
sudo systemctl start ip-monitor
sudo systemctl enable ip-monitor
```

### 4. Check status

```bash
sudo systemctl status ip-monitor
journalctl -u ip-monitor -f
```

## Telegram Bot Commands

- `/start` - Welcome message and available commands
- `/ip` - Get current server IP address
- `/status` - Get monitoring status and uptime
- `/history` - View last 10 IP changes
- `/history <n>` - View last N IP changes (max 50)

## Project Structure

```
ip-monitor/
├── src/
│   ├── index.ts              # Main application
│   ├── config/
│   │   └── env.ts            # Environment validation
│   ├── services/
│   │   ├── ip-checker.ts     # External IP detection
│   │   ├── telegram.ts       # Telegram bot service
│   │   └── storage.ts        # File-based storage
│   └── utils/
│       └── logger.ts         # Logging utility
├── scripts/
│   └── get-chat-id.ts        # Helper to get Telegram chat ID
├── data/                     # IP data storage
├── logs/                     # Application logs
└── dist/                     # Compiled JavaScript
```

## How It Works

1. **IP Monitoring**: Every 5 minutes, the app fetches your external IP from ipify API (with fallback to icanhazip.com)
2. **Change Detection**: Compares the current IP with the last known IP stored in `data/current-ip.txt`
3. **Notification**: If the IP changed, sends a Telegram message and saves to history
4. **History**: All IP changes are saved to `data/ip-history.json` with timestamps
5. **Bot Commands**: Listens for Telegram commands to provide IP information on demand

## Logging

- **Console**: Development mode outputs to console
- **File**: Production logs to `logs/ip-monitor.log`
- **Systemd**: Service logs available via `journalctl -u ip-monitor`

## Security

- Bot token stored in `.env` (never committed to git)
- File permissions restricted (chmod 600 .env)
- Runs as non-root user
- Systemd security features enabled

## Troubleshooting

### Bot not responding

Check if service is running:
```bash
sudo systemctl status ip-monitor
```

### View logs

```bash
journalctl -u ip-monitor -f
tail -f logs/ip-monitor.log
```

### Restart service

```bash
sudo systemctl restart ip-monitor
```

## License

MIT

## Author

MishkaZi
