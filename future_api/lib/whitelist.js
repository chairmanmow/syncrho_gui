// sbbs/mods/future_api/lib/whitelist.js
//
// Whitelist configuration for CREATE operations in FUTURE_API.
// Only resources explicitly listed here can be created via the API.
//
// This provides a sandbox for testing CREATE functionality before
// opening it up more broadly.

var FutureAPIWhitelist = {

    // =========================================================================
    // MESSAGE SUB-BOARDS ALLOWED FOR POSTING
    // These can be exact internal codes or partial matches.
    // The matching is case-insensitive and supports:
    //   - Exact match: "local-metatronsmusings"  
    //   - Short code: "metatronsmusings" (matches any group prefix)
    // =========================================================================
    MESSAGE_SUBS: [
        "metatronsmusings",
        "CHEESENETTRENDING",  // For trending topics such as bluesky discussions
        "CHEESENETBBSBUZZ", // For discussions that stem from other discussions on the forums
        "CHEESENETBREAKINGNEWS", // For news and current events discussions
        "CHEESENETCULTURE", // For discussions about movies, music, art, and general culture
        "CHEESENETDEBATE", // For more heated discussions and debates on various topics
        "CHEESENETSPORTSTALK", // For discussions about sports, games, and esports
        "CHEESENETPOLITICS", // For discussions about politics, policy, and government
        "CHEESENETADVERTISEMENTS", // For BBS advertisements and promotions
        "CHEESENETCREATIVE", // For sharing creative works like stories, poems, and art
        "CHEESENETSCIENCE", // For discussions about science, technology, and innovation
        "CHEESENETSYSOPS", // For discussions among BBS sysops and operators
        "CHEESENETTEST", // For testing and development purposes
        "CHEESENETDATA" // For sharing data files and resources related to cheeseNet operations
    ],

    // =========================================================================
    // FILE DIRECTORIES ALLOWED FOR UPLOADS
    // These can be exact internal codes or partial matches.
    // The matching is case-insensitive and supports:
    //   - Exact match: "main-metatronstuff"
    //   - Short code: "metatronstuff" (matches any library prefix)
    // =========================================================================
    FILE_DIRS: [
        "metatronstuff", "ORIGINALCONTENT_MP3S", "ORIGINALCONTENT_IMGS", "ORIGINALCONTENT_ANSI", "ORIGINALCONTENT_FUTURETEXTFILES", "memes",  // Main: METATRONSTUFF, MEMES (Stupid Memes); OriginalContent dirs
        "media_staging"  // Main: MEDIA_STAGING, hidden from users (ars=LEVEL 100, no new-scan); bot staging for social video posts
    ],

    // =========================================================================
    // PER-DIRECTORY UPLOAD POLICY
    // Keyed by the whitelisted short code above (case-insensitive). A dir
    // without an entry gets DEFAULT_DIR_POLICY.
    //   maxSize    - staged upload cap in bytes
    //   staging    - true: files are temporary; media_staging_purge.js removes
    //                anything older than ttlHours, and files/delete is the
    //                normal way to clean up after a post went out
    //   ttlHours   - purge age for staging dirs
    //   publicUrl  - base URL where the dir's files are served as static
    //                files (webv4_custom/root/media -> data/dirs/media_staging)
    // =========================================================================
    DEFAULT_DIR_POLICY: {
        maxSize: 16 * 1024 * 1024,
        staging: false,
        ttlHours: 0,
        publicUrl: null
    },

    FILE_DIR_POLICY: {
        "media_staging": {
            maxSize: 64 * 1024 * 1024,
            staging: true,
            ttlHours: 48,
            publicUrl: "https://futureland.today/media/"
        }
    },


    // =========================================================================
    // Helper functions
    // =========================================================================

    // Check if a message sub is whitelisted for posting
    // Supports partial matching - "metatronsmusings" matches "local-metatronsmusings"
    isSubWhitelisted: function(subCode) {
        if (!subCode) return false;
        var codeLower = String(subCode).toLowerCase();
        
        for (var i = 0; i < this.MESSAGE_SUBS.length; i++) {
            var whitelisted = this.MESSAGE_SUBS[i].toLowerCase();
            
            // Exact match
            if (codeLower === whitelisted) {
                return true;
            }
            
            // Check if the sub code ends with the whitelisted value (after a separator)
            // e.g., "local-metatronsmusings" ends with "-metatronsmusings"
            if (codeLower.indexOf("-" + whitelisted) !== -1 ||
                codeLower.indexOf("_" + whitelisted) !== -1) {
                return true;
            }
            
            // Check if whitelisted ends with the sub code (partial match other way)
            if (whitelisted.indexOf("-" + codeLower) !== -1 ||
                whitelisted.indexOf("_" + codeLower) !== -1) {
                return true;
            }
        }
        return false;
    },

    // Check if a file directory is whitelisted for uploads
    // Supports partial matching - "metatronstuff" matches "main-metatronstuff"
    isDirWhitelisted: function(dirCode) {
        if (!dirCode) return false;
        var codeLower = String(dirCode).toLowerCase();
        
        for (var i = 0; i < this.FILE_DIRS.length; i++) {
            var whitelisted = this.FILE_DIRS[i].toLowerCase();
            
            // Exact match
            if (codeLower === whitelisted) {
                return true;
            }
            
            // Check if the dir code ends with the whitelisted value (after a separator)
            if (codeLower.indexOf("-" + whitelisted) !== -1 ||
                codeLower.indexOf("_" + whitelisted) !== -1) {
                return true;
            }
            
            // Check if whitelisted ends with the dir code
            if (whitelisted.indexOf("-" + codeLower) !== -1 ||
                whitelisted.indexOf("_" + codeLower) !== -1) {
                return true;
            }
        }
        return false;
    },

    // Which FILE_DIRS entry a (full or short) dir code matches, or null.
    matchedDirEntry: function(dirCode) {
        if (!dirCode) return null;
        var codeLower = String(dirCode).toLowerCase();
        for (var i = 0; i < this.FILE_DIRS.length; i++) {
            var whitelisted = this.FILE_DIRS[i].toLowerCase();
            if (codeLower === whitelisted ||
                codeLower.indexOf("-" + whitelisted) !== -1 ||
                codeLower.indexOf("_" + whitelisted) !== -1 ||
                whitelisted.indexOf("-" + codeLower) !== -1 ||
                whitelisted.indexOf("_" + codeLower) !== -1) {
                return whitelisted;
            }
        }
        return null;
    },

    // Upload policy for a dir code (see FILE_DIR_POLICY). Always returns a
    // complete object; unknown/non-whitelisted codes get the defaults.
    getDirPolicy: function(dirCode) {
        var out = {};
        for (var k in this.DEFAULT_DIR_POLICY) out[k] = this.DEFAULT_DIR_POLICY[k];
        var entry = this.matchedDirEntry(dirCode);
        var policy = entry ? this.FILE_DIR_POLICY[entry] : null;
        if (policy) {
            for (var j in policy) out[j] = policy[j];
        }
        out.code = entry;
        return out;
    },

    // Short codes of the whitelisted dirs flagged as staging (purge targets)
    getStagingDirs: function() {
        var result = [];
        for (var code in this.FILE_DIR_POLICY) {
            if (this.FILE_DIR_POLICY[code] && this.FILE_DIR_POLICY[code].staging) result.push(code);
        }
        return result;
    },

    // Get list of whitelisted message subs for discovery
    getWhitelistedSubs: function() {
        return this.MESSAGE_SUBS.slice();
    },

    // Get list of whitelisted file dirs for discovery
    getWhitelistedDirs: function() {
        return this.FILE_DIRS.slice();
    }
};

// Export for use with load()
if (typeof module !== "undefined") module.exports = FutureAPIWhitelist;
