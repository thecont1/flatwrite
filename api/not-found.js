/**
 * flatwrite.md - Minimalist Markdown Editor
 *
 * Copyright (C) 2026 Mahesh Shantaram
 * Sole Proprietary Owner. All Rights Reserved.
 *
 * This file is part of flatwrite.md.
 * flatwrite.md is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * For commercial, closed-source embedding, and SaaS deployment exemptions,
 * a valid Commercial License Agreement is required. Contact: sales@flatwrite.md
 */

// api/not-found.js — internal catch-all for unknown /api paths.
// Vercel's filesystem functions do not provide a JSON 404 for unmatched API
// routes, so vercel.json routes exact /api and /api/* here after every known
// endpoint. Keep the body identical to the Worker fallback.
'use strict';

module.exports = function handleApiNotFound(req, res) {
  if (res && typeof res.status === 'function' && typeof res.status().json === 'function') {
    return res.status(404).json({ error: 'not_found' });
  }
  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error: 'not_found' }));
};
