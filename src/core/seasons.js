      function normalizeSeasonConfig(config, list = [], incoming = null) {
        const byId = new Map();
        const defaults = [config, incoming].filter(c => AJA.isValidSeasonId(c?.defaultSeasonId))
          .sort((a,b) => (Number(b.defaultSeasonUpdatedAt)||0) - (Number(a.defaultSeasonUpdatedAt)||0) || a.defaultSeasonId.localeCompare(b.defaultSeasonId));
        const defaultSeasonId = defaults[0]?.defaultSeasonId || '2027-spring';
        function add(id, value = {}) {
          const info = AJA.parseSeasonId(id);
          if (!info) return;
          const updatedAt = Number(value.updatedAt) || 0;
          if ((byId.get(id)?.updatedAt ?? -1) >= updatedAt) return;
          const status = ['active','closing','archived'].includes(value.status) ? value.status : info.type === 'spring' ? 'active' : 'closing';
          byId.set(id, { id, ...info, name: AJA.getSeasonLabel(id), status, updatedAt });
        }
        for (const c of [config, incoming]) if (Array.isArray(c?.seasons)) for (const s of c.seasons) add(s?.id, s);
        add(defaultSeasonId);
        for (const r of list) add(r.seasonId);
        for (const { graduationYear } of byId.values()) for (const type of ['spring','autumn']) add(AJA.buildSeasonId(graduationYear, type));
        return { version: 1, seasons: [...byId.values()].sort((a,b) => a.id.localeCompare(b.id)), defaultSeasonId,
          defaultSeasonUpdatedAt: Number(defaults[0]?.defaultSeasonUpdatedAt)||0, migrationVersion: config?.migrationVersion || incoming?.migrationVersion ? 1 : 0 };
      }
      function getScopedRecords(list, scope) {
        if (!scope || scope === 'all') return list;
        if (scope === 'none') return list.filter(r => !r.seasonId);
        return list.filter(r => r.seasonId === scope || r.seasonId?.split('-')[0] === scope);
      }
      function getDefaultSeasonId(config) { return config.defaultSeasonId; }
      function findHistoricalApplications(list, seed) {
        const key = companyGroupKey(seed);
        return list.filter(r => r.id !== seed.id && (r.id === seed.sourceRecordId || (r.seasonId !== seed.seasonId &&
          ((seed.applicationUrl && r.applicationUrl === seed.applicationUrl) || (key && sameCompanyGroup(companyGroupKey(r), key))))));
      }
      function createTransferDraft(r, seasonId, options = {}) {
        const {company, orgUnit, position, city, companyType} = r;
        const draft = {company, orgUnit, position, city, companyType, seasonId, sourceRecordId:r.id,
          applicationDate:'', applicationUrl:options.url === false ? '' : r.applicationUrl, stage:'待投递',
          timeline:[{stage:'待投递', at:localDateInput(new Date()), note:''}]};
        for (const field of ['referral','intent','salary']) if (options[field]) draft[field] = r[field];
        return draft;
      }
      function buildSeasonMigrationPreview(list, {seasonId, ids, move = false}) {
        const pool = list.filter(r => r.seasonId === seasonId);
        return list.filter(r => (move || !r.seasonId) && r.seasonId !== seasonId && (!ids || ids.has(r.id))).map(r => {
          const hit = findDuplicateRecord(pool, {...r,seasonId});
          pool.push({...r,seasonId});
          return {record:r, conflict:hit?.mode === 'duplicate'};
        });
      }
      function applySeasonMigration(list, {ids,seasonId,now = Date.now(),move = false}) {
        if (!AJA.isValidSeasonId(seasonId)) throw new Error('请选择有效的招聘季');
        return list.map(r => ids.has(r.id) && (move || !r.seasonId) && r.seasonId !== seasonId ? {...r,seasonId,seasonUpdatedAt:now} : r);
      }
      function mergeSeasonFields(a,b) {
        const delta = a.seasonUpdatedAt - b.seasonUpdatedAt;
        if (!delta && a.seasonId && b.seasonId && a.seasonId !== b.seasonId) return null;
        const source = delta > 0 || (!delta && a.seasonId) ? a : b;
        return {seasonId:source.seasonId, seasonUpdatedAt:source.seasonUpdatedAt, sourceRecordId:a.sourceRecordId || b.sourceRecordId};
      }
      function getCrossSeasonReminders(list, scope, now) {
        const visible = new Set(getScopedRecords(list,scope));
        const other = list.filter(r => !visible.has(r));
        const end = localDateInput(new Date(+now + 7*86400000));
        return { events:aggregateCalendarItems(collectCalendarEvents(other,now).filter(i => !i.settled && !i.terminal && i.date <= end && (i.overdue || i.type !== '其他'))),
          offers:other.filter(r => r.stage === 'Offer' && (!r.offer || r.offer.status === 'pending')) };
      }
      function pickSeasonFields(r) {
        return r ? {seasonId:r.seasonId,seasonUpdatedAt:r.seasonUpdatedAt,sourceRecordId:r.sourceRecordId} : {};
      }
