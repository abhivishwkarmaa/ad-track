import pool from '../db/connection.js';
import logger from '../utils/logger.js';
import publisherService from './publisherService.js';
import offerService from './offer.service.js';
import { generateTrackingURL, generateAlternativeTrackingURL, generateClickId, appendOfferParamPlaceholders } from '../utils/urlGenerator.js';
import offerParamsService from './offerParamsService.js';
import { getTenantIdFromRequest } from '../utils/tenantScope.js';
import offerPublicIdService from './offerPublicIdService.js';
import cacheService from './cacheService.js';

export class AssignmentService {
  async create(data, tenantId = null) {
    try {
      // ✅ CRITICAL: Require tenant_id for assignment creation
      if (!tenantId) {
        const err = new Error('Tenant context required to create assignment');
        err.statusCode = 400;
        throw err;
      }

      // Support both new multi-publisher format and legacy single-publisher format
      const isMultiPublisher = Array.isArray(data.publishers);

      if (isMultiPublisher) {
        return await this.createMultiple(data, tenantId);
      } else {
        return await this.createSingle(data, tenantId);
      }
    } catch (error) {
      logger.error('AssignmentService.create error:', error);
      throw error;
    }
  }

  async createMultiple(data, tenantId) {
    const { offer_id, publishers } = data;
    const baseURL = process.env.BASE_URL || process.env.TRACKING_BASE_URL || 'http://localhost:3000';
    const createdAssignments = [];
    const errors = [];

    // ✅ CRITICAL: Verify offer exists and belongs to tenant
    const offer = await offerService.getOfferById(offer_id, tenantId);
    if (!offer) {
      throw new Error(`Offer with id ${offer_id} not found or does not belong to this tenant`);
    }

    // Process each publisher assignment
    for (let i = 0; i < publishers.length; i++) {
      const pubData = publishers[i];

      try {
        // ✅ CRITICAL: Verify publisher exists and belongs to tenant
        const publisher = await publisherService.findById(pubData.publisher_id, tenantId);
        if (!publisher) {
          errors.push({
            index: i,
            publisher_id: pubData.publisher_id,
            error: `Publisher with id ${pubData.publisher_id} not found or does not belong to this tenant`,
          });
          continue;
        }

        // Store destination_url only if explicitly provided (override)
        // Do NOT generate tracking URLs - they are dynamic and generated at runtime
        const destinationUrl = pubData.destination_url || pubData.offer_url || null; // Support legacy field name
        const callbackUrl = pubData.callback_url || null; // Store only if explicitly provided (override)

        const [existingRows] = await pool.query(
          `SELECT id FROM publisher_offers
           WHERE publisher_id = ? AND offer_id = ? AND tenant_id = ?
           LIMIT 1`,
          [publisher.id, offer.id, tenantId]
        );
        const existingAssignment = Array.isArray(existingRows) ? existingRows[0] : existingRows;
        const cappingProvided = pubData.capping_type !== undefined
          || pubData.capping_budget !== undefined
          || pubData.capping_conversions !== undefined;

        // Prepare capping data
        // Convert 'none' to null for DB enum compatibility
        const capType = (pubData.capping_type && pubData.capping_type !== 'none') ? pubData.capping_type : null;
        const capDuration = pubData.capping_duration || null;
        const capAction = pubData.capping_action || 'stop';
        const capAmount = pubData.capping_amount || 0;

        const fallbackProvided = pubData.fallback_type !== undefined
          || pubData.fallback_url !== undefined
          || pubData.fallback_offer_id !== undefined;
        const fallbackType = capAction === 'fallback' ? (pubData.fallback_type || null) : null;
        const fallbackUrl = capAction === 'fallback' && pubData.fallback_type === 'custom'
          ? (pubData.fallback_url || null)
          : null;
        const fallbackOfferId = capAction === 'fallback' && pubData.fallback_type === 'offer' && pubData.fallback_offer_id
          ? await this.resolveFallbackOfferInternalId(pubData.fallback_offer_id, tenantId)
          : null;

        let budgetAmount = null;
        let convAmount = null;

        if (capType === 'budget') budgetAmount = capAmount;
        if (capType === 'conversion') convAmount = capAmount;

        // Legacy compatibility: Sync legacy duration columns
        const cappingBudgetDuration = capType === 'budget' ? capDuration : null;
        const cappingConversionsDuration = capType === 'conversion' ? capDuration : null;

        if (existingAssignment?.id) {
          const updateFields = [
            'payout_override = ?',
            'conversion_approval_percentage = ?',
            'callback_url = ?',
            'destination_url = ?',
            'notes = ?',
            'status = ?',
          ];
          const updateValues = [
            pubData.payout_override || null,
            pubData.conversion_approval_percentage || null,
            callbackUrl,
            destinationUrl,
            pubData.notes || null,
            pubData.status || 'active',
          ];

          // Existing assignment capping is overwritten only when the client sent capping fields.
          // Fallback destination is cleared only when the action is not fallback, or when the
          // client actually sent fallback fields. A save that omits them keeps the current offer.
          if (cappingProvided) {
            updateFields.push(
              'capping_type = ?',
              'capping_duration = ?',
              'capping_action = ?',
              'capping_budget_duration = ?',
              'capping_budget_amount = ?',
              'capping_conversions_duration = ?',
              'capping_conversions_amount = ?'
            );
            updateValues.push(
              capType,
              capDuration,
              capAction,
              cappingBudgetDuration,
              budgetAmount,
              cappingConversionsDuration,
              convAmount
            );
            if (capAction !== 'fallback' || fallbackProvided) {
              updateFields.push('fallback_type = ?', 'fallback_url = ?', 'fallback_offer_id = ?');
              updateValues.push(fallbackType, fallbackUrl, fallbackOfferId);
            }
          }

          updateValues.push(existingAssignment.id, tenantId);
          await pool.query(
            `UPDATE publisher_offers SET ${updateFields.join(', ')} WHERE id = ? AND tenant_id = ?`,
            updateValues
          );
        } else {
          // Generate stable public_assignment_id only for new rows.
          const publicAssignmentId = await offerPublicIdService.generatePublicAssignmentId(tenantId);

          await pool.query(
            `INSERT INTO publisher_offers (
              publisher_id, offer_id, tenant_id, public_assignment_id, payout_override, 
              conversion_approval_percentage,
              capping_type, capping_duration, capping_action,
              fallback_type, fallback_url, fallback_offer_id,
              capping_budget_duration, capping_budget_amount,
              capping_conversions_duration, capping_conversions_amount,
              callback_url, destination_url,
              notes, status, assigned_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
            [
              publisher.id, // 🔥 Use resolved internal ID
              offer.id,     // 🔥 Use resolved internal ID
              tenantId,
              publicAssignmentId,
              pubData.payout_override || null,
              pubData.conversion_approval_percentage || null,
              capType,
              capDuration,
              capAction,
              fallbackType,
              fallbackUrl,
              fallbackOfferId,
              cappingBudgetDuration,
              budgetAmount,
              cappingConversionsDuration,
              convAmount,
              callbackUrl,
              destinationUrl,
              pubData.notes || null,
              pubData.status || 'active',
            ]
          );
        }

        // ✅ CRITICAL: Fetch the created/updated assignment with tenant_id filtering
        const [rows] = await pool.query(
          `SELECT po.*, 
                  p.email as publisher_email, p.company_name as publisher_company,
                  o.name as offer_name, o.category as offer_category
           FROM publisher_offers po
           JOIN publishers p ON po.publisher_id = p.id
           JOIN offers o ON po.offer_id = o.id
           WHERE po.publisher_id = ? AND po.offer_id = ? AND po.tenant_id = ?
           LIMIT 1`,
          [publisher.id, offer.id, tenantId]
        );

        const assignment = Array.isArray(rows) ? rows[0] : rows;

        if (assignment) {
          createdAssignments.push(this.formatAssignment(assignment));
          // Invalidate cache
          await cacheService.invalidateAssignment(publisher.id, offer.id, tenantId);
        }
      } catch (error) {
        let errorMessage = error.message || 'Failed to create assignment';

        // Check if it's a database schema error (missing columns)
        if (error.code === 'ER_BAD_FIELD_ERROR' || error.message?.includes('Unknown column')) {
          errorMessage = 'Database schema is outdated. Please update the database schema to match the current backend.';
          logger.error('AssignmentService.createMultiple: Database schema error - schema update required');
        }

        errors.push({
          index: i,
          publisher_id: pubData.publisher_id,
          error: errorMessage,
        });
        logger.error(`AssignmentService.createMultiple error for publisher ${pubData.publisher_id}:`, error);
      }
    }

    // If all failed, throw error
    if (createdAssignments.length === 0 && errors.length > 0) {
      throw new Error(`Failed to create assignments: ${errors.map(e => e.error).join('; ')}`);
    }

    return {
      assignments: createdAssignments,
      errors: errors.length > 0 ? errors : undefined,
    };
  }

  async createSingle(data, tenantId) {
    // ✅ CRITICAL: Legacy single-publisher format support with tenant isolation
    const publisher = await publisherService.findById(data.publisher_id, tenantId);
    if (!publisher) {
      throw new Error('Publisher not found or does not belong to this tenant');
    }

    const offer = await offerService.getOfferById(data.offer_id, tenantId);
    if (!offer) {
      throw new Error('Offer not found or does not belong to this tenant');
    }

    // Store destination_url only if explicitly provided (override)
    // Do NOT generate tracking URLs - they are dynamic and generated at runtime
    const destinationUrl = data.destination_url || data.offer_url || null; // Support legacy field name
    const callbackUrl = data.callback_url || null; // Store only if explicitly provided (override)
    //https://url.promotrking.com/landing/subscribe?partner=Pulp&service=MadFunny-or&clickId=<CLICK_ID>
    const [existingRows] = await pool.query(
      `SELECT id FROM publisher_offers
       WHERE publisher_id = ? AND offer_id = ? AND tenant_id = ?
       LIMIT 1`,
      [publisher.id, offer.id, tenantId]
    );
    const existingAssignment = Array.isArray(existingRows) ? existingRows[0] : existingRows;

    if (existingAssignment?.id) {
      await pool.query(
        `UPDATE publisher_offers
         SET payout_override = ?, cap_override = ?, callback_url = ?, destination_url = ?, notes = ?, status = ?
         WHERE id = ? AND tenant_id = ?`,
        [
          data.payout_override || null,
          data.cap_override || null,
          callbackUrl,
          destinationUrl,
          data.notes || null,
          data.status || 'active',
          existingAssignment.id,
          tenantId,
        ]
      );
    } else {
      const publicAssignmentId = await offerPublicIdService.generatePublicAssignmentId(tenantId);
      await pool.query(
        `INSERT INTO publisher_offers (
          publisher_id, offer_id, tenant_id, public_assignment_id, payout_override, cap_override, 
          callback_url, destination_url,
          notes, status, assigned_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
        [
          publisher.id,
          offer.id,
          tenantId,
          publicAssignmentId,
          data.payout_override || null,
          data.cap_override || null,
          callbackUrl,
          destinationUrl,
          data.notes || null,
          data.status || 'active',
        ]
      );
    }

    // ✅ CRITICAL: Fetch with tenant_id filtering
    const [rows] = await pool.query(
      `SELECT po.*, 
              p.email as publisher_email, p.company_name as publisher_company, p.public_publisher_id,
              o.name as offer_name, o.category as offer_category, o.public_offer_id
       FROM publisher_offers po
       JOIN publishers p ON po.publisher_id = p.id
       JOIN offers o ON po.offer_id = o.id
       WHERE po.publisher_id = ? AND po.offer_id = ? AND po.tenant_id = ?
       LIMIT 1`,
      [publisher.id, offer.id, tenantId]
    );

    const assignment = Array.isArray(rows) ? rows[0] : rows;
    if (assignment) {
      await cacheService.invalidateAssignment(publisher.id, offer.id, tenantId);
    }
    return this.formatAssignment(assignment);
  }

  async resolveFallbackOfferInternalId(fallbackOfferId, tenantId) {
    if (fallbackOfferId == null || fallbackOfferId === '' || !tenantId) return null;
    const numericId = parseInt(fallbackOfferId, 10);
    if (!Number.isInteger(numericId) || numericId < 1) return null;

    const [internalRows] = await pool.query(
      'SELECT id FROM offers WHERE tenant_id = ? AND id = ? LIMIT 1',
      [tenantId, numericId]
    );
    if (internalRows?.[0]?.id) return internalRows[0].id;

    const [publicRows] = await pool.query(
      'SELECT id FROM offers WHERE tenant_id = ? AND public_offer_id = ? LIMIT 1',
      [tenantId, numericId]
    );
    return publicRows?.[0]?.id ?? null;
  }

  formatAssignment(assignment) {
    if (!assignment) return null;

    // Offer detail page "Share" section expects a payout even when assignment payout is NULL.
    // If assignment payout_override is NULL, fall back to offer's affiliate payout.
    const offerPayout = assignment.offer_affiliate_amount ?? null;
    const effectivePayoutOverride = (assignment.payout_override ?? offerPayout);

    return {
      id: assignment.public_assignment_id || assignment.id,
      internal_id: assignment.id,
      internal_publisher_id: assignment.publisher_id,
      internal_offer_id: assignment.offer_id,
      publisher_id: assignment.publisher_id,
      public_publisher_id: assignment.public_publisher_id,
      offer_id: assignment.offer_id,
      public_offer_id: assignment.public_offer_id,
      payout_override: effectivePayoutOverride,
      cap_override: assignment.cap_override,
      conversion_approval_percentage: assignment.conversion_approval_percentage,
      capping_type: assignment.capping_type,
      capping_duration: assignment.capping_duration,
      capping_action: assignment.capping_action,
      fallback_type: assignment.fallback_type,
      fallback_url: assignment.fallback_url,
      fallback_offer_id: assignment.fallback_offer_id,
      fallback_offer_name: assignment.fallback_offer_name || null,
      fallback_public_offer_id: assignment.fallback_public_offer_id || null,
      capping_amount: assignment.capping_type === 'budget'
        ? assignment.capping_budget_amount
        : (assignment.capping_type === 'conversion' ? assignment.capping_conversions_amount : null),
      // Keep legacy structure for backward compat if needed by frontend
      capping_budget: assignment.capping_budget_duration ? {
        duration: assignment.capping_budget_duration,
        amount: assignment.capping_budget_amount,
      } : null,
      capping_conversions: assignment.capping_conversions_duration ? {
        duration: assignment.capping_conversions_duration,
        amount: assignment.capping_conversions_amount,
      } : null,
      callback_url: assignment.callback_url,
      destination_url: assignment.destination_url,
      notes: assignment.notes,
      status: assignment.status,
      assigned_at: assignment.assigned_at,
      tenant_id: assignment.tenant_id,
      // Related data
      publisher_email: assignment.publisher_email,
      publisher_company: assignment.publisher_company,
      offer_name: assignment.offer_name,
      offer_category: assignment.offer_category,
    };
  }

  /**
   * Resolve public_assignment_id (from UI) to internal DB id using tenant + public id.
   * Backend receives public id; use this before any DB write/lookup by id.
   */
  async getInternalAssignmentIdByPublicId(publicAssignmentId, tenantId) {
    if (publicAssignmentId == null || !tenantId) return null;
    try {
      const [rows] = await pool.query(
        'SELECT id FROM publisher_offers WHERE tenant_id = ? AND public_assignment_id = ? LIMIT 1',
        [tenantId, publicAssignmentId]
      );
      return rows?.[0]?.id ?? null;
    } catch (e) {
      if (e.code === 'ER_BAD_FIELD_ERROR') return null;
      throw e;
    }
  }

  /**
   * Resolve assignment for write APIs.
   * Prefer public_assignment_id (API contract). Fall back to internal PK only when
   * no public match exists — avoids updating the wrong row when internal ids and
   * public_assignment_ids overlap in the same tenant.
   */
  async resolveAssignmentForWrite(id, tenantId) {
    if (id == null || id === '' || !tenantId) return null;

    const byPublicId = await this.getInternalAssignmentIdByPublicId(id, tenantId);
    if (byPublicId != null) {
      return this.findById(byPublicId, tenantId, true);
    }

    return this.findById(id, tenantId, true);
  }

  /**
   * Resolve assignment for tracking URL. When internalOfferId is set, scope to that offer
   * so public_assignment_id collisions across offers cannot return the wrong publisher pub_id.
   */
  async findAssignmentForTrackingUrl(idParam, tenantId, internalOfferId = null) {
    if (idParam == null || idParam === '' || !tenantId) return null;

    const idStr = String(idParam).trim();
    const idNum = Number(idStr);
    if (!Number.isInteger(idNum) || idNum < 1) return null;

    const assignmentSelect = `SELECT po.*, 
              p.email as publisher_email, p.company_name as publisher_company, p.public_publisher_id,
              o.name as offer_name, o.category as offer_category, o.public_offer_id,
              o.affiliate_amount as offer_affiliate_amount
       FROM publisher_offers po
       JOIN publishers p ON po.publisher_id = p.id
       JOIN offers o ON po.offer_id = o.id
       WHERE po.tenant_id = ?`;
    const offerFilter = internalOfferId != null ? ' AND po.offer_id = ?' : '';
    const baseParams = [tenantId];

    try {
      const params = internalOfferId != null
        ? [...baseParams, idNum, internalOfferId]
        : [...baseParams, idNum];
      const [byPublicAssignment] = await pool.query(
        `${assignmentSelect} AND po.public_assignment_id = ?${offerFilter} LIMIT 1`,
        params
      );
      if (byPublicAssignment?.[0]) {
        return this.formatAssignment(byPublicAssignment[0]);
      }
    } catch (err) {
      if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    }

    const byInternalParams = internalOfferId != null
      ? [...baseParams, idNum, internalOfferId]
      : [...baseParams, idNum];
    const [byInternalId] = await pool.query(
      `${assignmentSelect} AND po.id = ?${offerFilter} LIMIT 1`,
      byInternalParams
    );
    if (byInternalId?.[0]) {
      return this.formatAssignment(byInternalId[0]);
    }

    if (internalOfferId != null) {
      const byPublisherPublicIdParams = [...baseParams, idNum, internalOfferId];
      const [byPublisherPublicId] = await pool.query(
        `${assignmentSelect} AND p.public_publisher_id = ?${offerFilter} LIMIT 1`,
        byPublisherPublicIdParams
      );
      if (byPublisherPublicId?.[0]) {
        return this.formatAssignment(byPublisherPublicId[0]);
      }
    }

    return null;
  }

  async findById(id, tenantId = null, internalOnly = false) {
    if (id === undefined || id === null || id === '') return null;
    // Normalize id (route params can be string; ensure we don't pass path segments like "2/tracking-url")
    const idStr = String(id).trim();
    const idNum = Number(idStr);
    const numericId = Number.isInteger(idNum) ? idNum : idStr;

    // 1. Try Public ID first (unless strict internal lookup)
    if (tenantId && !internalOnly) {
      try {
        const [publicRows] = await pool.query(
          `SELECT po.*, 
                  p.email as publisher_email, p.company_name as publisher_company, p.public_publisher_id,
                  o.name as offer_name, o.category as offer_category, o.public_offer_id,
                  o.affiliate_amount as offer_affiliate_amount,
                  fo.name as fallback_offer_name, fo.public_offer_id as fallback_public_offer_id
           FROM publisher_offers po
           JOIN publishers p ON po.publisher_id = p.id
           JOIN offers o ON po.offer_id = o.id
           LEFT JOIN offers fo ON fo.id = po.fallback_offer_id
           WHERE po.public_assignment_id = ? AND po.tenant_id = ? LIMIT 1`,
          [numericId, tenantId]
        );
        if (publicRows && publicRows.length > 0) {
          return this.formatAssignment(publicRows[0]);
        }
      } catch (err) {
        if (err.code === 'ER_BAD_FIELD_ERROR') {
          logger.warn('assignmentService.findById: public_assignment_id column missing, using internal id only');
        } else {
          throw err;
        }
      }
    }

    // 2. Fallback to internal ID (use numeric id for primary key lookup)
    let query = `SELECT po.*, 
              p.email as publisher_email, p.company_name as publisher_company, p.public_publisher_id,
              o.name as offer_name, o.category as offer_category, o.public_offer_id,
              o.affiliate_amount as offer_affiliate_amount,
              fo.name as fallback_offer_name, fo.public_offer_id as fallback_public_offer_id
       FROM publisher_offers po
       JOIN publishers p ON po.publisher_id = p.id
       JOIN offers o ON po.offer_id = o.id
       LEFT JOIN offers fo ON fo.id = po.fallback_offer_id
       WHERE po.id = ?`;
    const params = [numericId];

    if (tenantId) {
      query += ' AND po.tenant_id = ?';
      params.push(tenantId);
    }

    const [rows] = await pool.query(query, params);
    const assignment = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    return assignment ? this.formatAssignment(assignment) : null;
  }

  async findByPublisherAndOffer(publisherId, offerId, tenantId) {
    const [rows] = await pool.query(
      `SELECT po.*, 
              p.email as publisher_email, p.company_name as publisher_company, p.public_publisher_id,
              o.name as offer_name, o.category as offer_category, o.public_offer_id,
              o.affiliate_amount as offer_affiliate_amount
       FROM publisher_offers po
       JOIN publishers p ON po.publisher_id = p.id
       JOIN offers o ON po.offer_id = o.id
       WHERE po.publisher_id = ? AND po.offer_id = ? AND po.tenant_id = ?
       LIMIT 1`,
      [publisherId, offerId, tenantId]
    );
    const assignment = Array.isArray(rows) ? rows[0] : rows;
    return this.formatAssignment(assignment);
  }

  async findAll(filters = {}, tenantId = null) {
    // ✅ CRITICAL: Require tenant_id for listing assignments
    if (!tenantId) {
      const err = new Error('Tenant context required to list assignments');
      err.statusCode = 400;
      throw err;
    }

    let query = `
      SELECT po.*, 
             p.email as publisher_email, p.company_name as publisher_company, p.public_publisher_id,
             o.name as offer_name, o.category as offer_category, o.public_offer_id,
             o.affiliate_amount as offer_affiliate_amount,
             fo.name as fallback_offer_name, fo.public_offer_id as fallback_public_offer_id
      FROM publisher_offers po
      JOIN publishers p ON po.publisher_id = p.id
      JOIN offers o ON po.offer_id = o.id
      LEFT JOIN offers fo ON fo.id = po.fallback_offer_id
      WHERE po.tenant_id = ?
    `;
    const params = [tenantId]; // ✅ CRITICAL: Always filter by tenant_id

    if (filters.publisher_id) {
      query += ` AND po.publisher_id = ?`;
      params.push(filters.publisher_id);
    }

    if (filters.offer_id) {
      query += ` AND po.offer_id = ?`;
      params.push(filters.offer_id);
    }

    if (filters.status) {
      query += ` AND po.status = ?`;
      params.push(filters.status);
    }

    if (filters.search && String(filters.search).trim()) {
      const term = `%${String(filters.search).trim()}%`;
      query += ` AND (
        o.name LIKE ?
        OR CAST(o.public_offer_id AS CHAR) LIKE ?
        OR p.email LIKE ?
        OR IFNULL(p.company_name, '') LIKE ?
        OR IFNULL(p.first_name, '') LIKE ?
        OR CAST(p.public_publisher_id AS CHAR) LIKE ?
      )`;
      params.push(term, term, term, term, term, term);
    }

    const page = Math.max(1, parseInt(filters.page, 10) || 1);
    const requestedLimit = parseInt(filters.limit, 10);
    const limit = Math.min(20, Math.max(1, requestedLimit > 0 ? requestedLimit : 20));
    const offset = (page - 1) * limit;

    const countQuery = query.replace(
      /SELECT[\s\S]*?FROM publisher_offers po/,
      'SELECT COUNT(*) AS total FROM publisher_offers po'
    );
    const [countRows] = await pool.query(countQuery, params);
    const total = Number(countRows?.[0]?.total || 0);

    query += ' ORDER BY po.assigned_at DESC LIMIT ? OFFSET ?';
    const [rows] = await pool.query(query, [...params, limit, offset]);
    return {
      data: rows.map(row => this.formatAssignment(row)),
      pagination: {
        page,
        limit,
        total,
        totalPages: total ? Math.ceil(total / limit) : 0,
      },
    };
  }

  async generateTrackingURL(assignmentId, baseURL, format = 'standard', tenantId = null, overridePublicOfferId = null) {

    const assignment = await this.findById(assignmentId, tenantId, true);

    if (!assignment) {
      return null;
    }

    const internalOfferId = assignment.internal_offer_id ?? assignment.offer_id;
    const internalPublisherId = assignment.internal_publisher_id ?? assignment.publisher_id;

    // 🔥 CRITICAL: Fetch offer strictly by Internal ID to avoid Public ID collision
    const offer = await offerService.getOfferById(internalOfferId, tenantId, true);
    if (!offer) {
      logger.error('Offer not found for assignment', {
        assignment_id: assignmentId,
        internal_offer_id: internalOfferId,
        tenant_id: tenantId
      });
      return null;
    }

    // When called from offer detail page, use page's offer public id so tracking URL always shows correct offer_id
    const publicOfferId = overridePublicOfferId != null
      ? overridePublicOfferId
      : (offer.public_offer_id || offer.display_id || offer.id);
    if (!publicOfferId) {
      logger.error('Offer missing public identity', {
        offer_id: offer.id,
        offer_name: offer.name,
        tenant_id: tenantId
      });
      return null;
    }

    const publisher = await publisherService.findById(internalPublisherId, tenantId, true);
    const publicPublisherId = assignment.public_publisher_id
      ?? (publisher ? (publisher.public_publisher_id || publisher.id) : null);
    if (!publicPublisherId) {
      logger.error('Publisher missing public identity for tracking URL', {
        assignment_id: assignmentId,
        internal_publisher_id: internalPublisherId,
        tenant_id: tenantId,
      });
      return null;
    }

    if (format === 'alternative') {
      const advertiserId = offer.advertiser_id;

      let altUrl = generateAlternativeTrackingURL(
        baseURL,
        publicOfferId,
        publicPublisherId,
        advertiserId,
        { rcid: '{replace_it}' }
      );
      const offerParams = await offerParamsService.getOfferParams(internalOfferId, tenantId);
      altUrl = appendOfferParamPlaceholders(altUrl, offerParams);
      return this._trackingUrlPayload(altUrl, offerParams);
    }

    const offerParams = await offerParamsService.getOfferParams(internalOfferId, tenantId);

    let trackingUrl = generateTrackingURL(
      baseURL,
      publicOfferId,
      publicPublisherId,
      { click_id: '{click_id}' }
    );
    trackingUrl = appendOfferParamPlaceholders(trackingUrl, offerParams);

    return this._trackingUrlPayload(trackingUrl, offerParams);
  }

  _trackingUrlPayload(trackingUrl, offerParams = []) {
    const list = Array.isArray(offerParams) ? offerParams : [];
    return {
      tracking_url: trackingUrl,
      offer_params: list.map((p) => ({
        param_key: p.param_key,
        is_required: Boolean(p.is_required === 1 || p.is_required === true),
        default_value: p.default_value ?? null,
      })),
      required_params: list
        .filter((p) => p.is_required === 1 || p.is_required === true)
        .map((p) => p.param_key),
    };
  }

  async getPayout(assignmentId, tenantId = null) {
    const assignment = await this.findById(assignmentId, tenantId);
    if (!assignment) {
      return null;
    }

    // If payout_override exists, use it; otherwise use offer's affiliate_model_cost
    if (assignment.payout_override) {
      return parseFloat(assignment.payout_override);
    }

    const offer = await offerService.getOfferById(assignment.offer_id, tenantId, true);
    return offer ? parseFloat(offer.affiliate_model_cost) : null;
  }

  async update(id, data, tenantId = null) {
    try {
      if (!tenantId) {
        const err = new Error('Tenant context required to update assignment');
        err.statusCode = 400;
        throw err;
      }

      // Resolve public assignment id first; only fall back to internal PK if no public match.
      // Never treat an internal PK as public_assignment_id when both namespaces overlap
      // (e.g. dolpus internal id 57 vs another row with public_assignment_id 57).
      const existing = await this.resolveAssignmentForWrite(id, tenantId);
      if (!existing) {
        return null;
      }

      // Prepare update fields
      const updateFields = [];
      const updateValues = [];

      if (data.capping_type !== undefined) {
        updateFields.push('capping_type = ?');
        updateValues.push(data.capping_type === 'none' ? null : data.capping_type);

        if (data.capping_type === 'budget') {
          updateFields.push('capping_budget_duration = ?', 'capping_budget_amount = ?');
          // If type is budget, clear conversion fields? Or keep them?
          // Safer to clear or ignore. Let's set them.
          updateValues.push(data.capping_duration || null, data.capping_amount || 0);

          updateFields.push('capping_conversions_duration = ?', 'capping_conversions_amount = ?');
          updateValues.push(null, null);

        } else if (data.capping_type === 'conversion') {
          updateFields.push('capping_conversions_duration = ?', 'capping_conversions_amount = ?');
          updateValues.push(data.capping_duration || null, data.capping_amount || 0);

          updateFields.push('capping_budget_duration = ?', 'capping_budget_amount = ?');
          updateValues.push(null, null);
        } else {
          // Type is none/null
          updateFields.push('capping_budget_duration = ?', 'capping_budget_amount = ?', 'capping_conversions_duration = ?', 'capping_conversions_amount = ?');
          updateValues.push(null, null, null, null);
        }
      }

      if (data.capping_duration !== undefined) {
        updateFields.push('capping_duration = ?');
        updateValues.push(data.capping_duration);
      }
      if (data.capping_action !== undefined) {
        updateFields.push('capping_action = ?');
        updateValues.push(data.capping_action);
        if (data.capping_action !== 'fallback') {
          updateFields.push('fallback_type = ?', 'fallback_url = ?', 'fallback_offer_id = ?');
          updateValues.push(null, null, null);
        }
      }

      if (data.capping_action === undefined || data.capping_action === 'fallback') {
        if (data.fallback_type !== undefined) {
          updateFields.push('fallback_type = ?');
          updateValues.push(data.fallback_type);
        }
        if (data.fallback_url !== undefined) {
          updateFields.push('fallback_url = ?');
          updateValues.push(data.fallback_url || null);
        }
        if (data.fallback_offer_id !== undefined) {
          updateFields.push('fallback_offer_id = ?');
          const resolvedFallbackId = data.fallback_offer_id == null
            ? null
            : await this.resolveFallbackOfferInternalId(data.fallback_offer_id, tenantId);
          updateValues.push(resolvedFallbackId ?? data.fallback_offer_id ?? null);
        }
      }

      // Legacy support (optional, if frontend sends old structure)
      if (data.capping_budget !== undefined && data.capping_type === undefined) {
        // If legacy params are sent without new type, map likely type 'budget'
        updateFields.push('capping_budget_duration = ?', 'capping_budget_amount = ?');
        updateValues.push(data.capping_budget?.duration || null, data.capping_budget?.amount || null);
      }
      if (data.capping_conversions !== undefined && data.capping_type === undefined) {
        updateFields.push('capping_conversions_duration = ?', 'capping_conversions_amount = ?');
        updateValues.push(data.capping_conversions?.duration || null, data.capping_conversions?.amount || null);
      }
      if (data.payout_override !== undefined) {
        updateFields.push('payout_override = ?');
        updateValues.push(data.payout_override ?? null);
      }
      if (data.conversion_approval_percentage !== undefined) {
        updateFields.push('conversion_approval_percentage = ?');
        updateValues.push(data.conversion_approval_percentage ?? null);
      }
      if (data.callback_url !== undefined) {
        updateFields.push('callback_url = ?');
        updateValues.push(data.callback_url || null);
      }
      if (data.destination_url !== undefined || data.offer_url !== undefined) {
        // Support both new field name and legacy field name
        const destinationUrl = data.destination_url !== undefined ? data.destination_url : data.offer_url;
        updateFields.push('destination_url = ?');
        updateValues.push(destinationUrl || null);
      }
      if (data.notes !== undefined) {
        updateFields.push('notes = ?');
        updateValues.push(data.notes || null);
      }
      if (data.status !== undefined) {
        updateFields.push('status = ?');
        updateValues.push(data.status);
      }

      if (updateFields.length === 0) {
        return existing;
      }

      // DB me hamesha internal id se update (id = publisher_offers.id)
      const dbId = existing.internal_id;
      updateValues.push(dbId);

      let updateQuery = `UPDATE publisher_offers SET ${updateFields.join(', ')} WHERE id = ?`;
      if (tenantId) {
        updateQuery += ' AND tenant_id = ?';
        updateValues.push(tenantId);
      }

      await pool.query(updateQuery, updateValues);

      logger.info(`Updated assignment (public id ${id}, internal ${dbId})`);

      await cacheService.invalidateAssignment(existing.internal_publisher_id || existing.publisher_id, existing.internal_offer_id || existing.offer_id, tenantId);

      return await this.findById(dbId, tenantId, true);
    } catch (error) {
      logger.error('AssignmentService.update error:', error);
      throw error;
    }
  }

  async delete(id, tenantId = null) {
    if (!tenantId) {
      const err = new Error('Tenant context required to delete assignment');
      err.statusCode = 400;
      throw err;
    }

    const existing = await this.resolveAssignmentForWrite(id, tenantId);
    if (!existing) {
      return null;
    }

    const dbId = existing.internal_id;
    let query = `DELETE FROM publisher_offers WHERE id = ?`;
    const params = [dbId];

    if (tenantId) {
      query += ' AND tenant_id = ?';
      params.push(tenantId);
    }

    const [result] = await pool.query(query, params);
    if (result.affectedRows === 0) {
      return null;
    }
    await cacheService.invalidateAssignment(existing.internal_publisher_id || existing.publisher_id, existing.internal_offer_id || existing.offer_id, tenantId);

    return existing;
  }
}

export default new AssignmentService();

