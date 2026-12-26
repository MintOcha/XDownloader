(() => {
    let debug = false
    let emptyResponses = 0
    const log = (...args) => { if (debug) console.log('[XDownloader:capture]', ...args) }
    const fetch = window.fetch
    const { open, send } = XMLHttpRequest.prototype

    window.addEventListener('message', event => {
        if (event.source !== window || event.origin !== location.origin) return
        if (event.data?.type === 'xdownloader:debug') {
            debug = event.data.enabled === true
            emptyResponses = 0
            log('debug logging enabled on', location.href)
        }
    })

    for (const method of ['pushState', 'replaceState']) {
        const navigate = history[method]
        history[method] = function (...args) {
            const previous = location.pathname
            const result = navigate.apply(this, args)
            if (location.pathname !== previous) window.postMessage({ type: 'xdownloader:navigation' }, location.origin)
            return result
        }
    }

    const graphql = input => {
        const url = URL.parse(typeof input === 'string' ? input : input?.url ?? input?.href ?? '', location.href)
        if (!url) return false
        const host = url.hostname
        return (host === location.hostname || host.endsWith('.x.com') || host.endsWith('.twitter.com'))
            && url.pathname.includes('/graphql/')
    }

    function tweetId(node) {
        if (typeof node.rest_id === 'string' && /^\d+$/.test(node.rest_id)) return node.rest_id
        if (typeof node.legacy?.id_str === 'string') return node.legacy.id_str
        if (typeof node.id === 'string') {
            try {
                const match = atob(node.id).match(/(\d+)$/)
                if (match) return match[1]
            } catch {}
        }
        return null
    }

    function variantsOf(item) {
        const variants = []
        const seen = new Set()
        const stack = [item]
        while (stack.length) {
            const node = stack.pop()
            if (!node || typeof node !== 'object') continue
            if (typeof node.url === 'string' && ('bitrate' in node || String(node.content_type || '').includes('video'))) {
                if (!seen.has(node.url)) {
                    seen.add(node.url)
                    variants.push({ url: node.url, bitrate: node.bitrate })
                }
                continue
            }
            for (const key in node) {
                const child = node[key]
                if (child && typeof child === 'object') stack.push(child)
            }
        }
        return variants
    }

    function readResponse(response) {
        const root = response?.data
        if (!root || typeof root !== 'object') return
        const posts = []
        const stack = [root]
        while (stack.length) {
            const node = stack.pop()
            if (!node || typeof node !== 'object') continue
            const id = (node.__typename === 'Tweet' || node.legacy?.extended_entities) ? tweetId(node) : null
            if (id) {
                const unwrap = result => result?.tweet ?? result
                const quote = unwrap(node.quoted_status_result?.result)
                const repost = unwrap(node.legacy?.retweeted_status_result?.result ?? node.retweeted_status_result?.result)
                const rawMedia = node.media_entities2 ?? node.legacy?.extended_entities?.media ?? node.legacy?.entities?.media ?? []
                const media = (Array.isArray(rawMedia) ? rawMedia : Object.values(rawMedia))
                    .filter(item => item?.media_url_https && item?.type)
                const author = node.core?.user_results?.result
                const related = [quote && tweetId(quote), repost && tweetId(repost), node.legacy?.quoted_status_id_str].filter(Boolean)
                if (media.length || related.length) {
                    posts.push({
                        id,
                        owner: author?.core?.screen_name ?? author?.legacy?.screen_name,
                        related,
                        media: media.map(item => ({
                            id: item.id_str ?? item.media_key,
                            kind: item.type,
                            preview: item.media_url_https,
                            variants: variantsOf(item),
                        })),
                    })
                }
                if (quote) stack.push(quote)
                if (repost) stack.push(repost)
                continue
            }
            for (const key in node) {
                const child = node[key]
                if (child && typeof child === 'object') stack.push(child)
            }
        }
        if (posts.length) {
            log('captured posts:', posts.map(p => `${p.id}(${p.media.length})`).join(' '))
            window.postMessage({ type: 'xdownloader:media', posts }, location.origin)
        } else if (debug && ++emptyResponses <= 10) {
            log('graphql response with 0 posts')
        }
    }

    function capture(text) {
        try { if (text.trim()) readResponse(JSON.parse(text)) }
        catch (error) { log('could not read media metadata:', error.name) }
    }

    window.fetch = async function (input, ...args) {
        const response = await fetch.call(this, input, ...args)
        if (response.ok && graphql(input)) response.clone().text().then(capture, () => {})
        return response
    }

    const observed = new WeakSet()
    XMLHttpRequest.prototype.open = function (method, url, ...args) {
        const result = open.call(this, method, url, ...args)
        if (graphql(url)) observed.add(this)
        else observed.delete(this)
        return result
    }
    XMLHttpRequest.prototype.send = function (...args) {
        if (observed.has(this)) this.addEventListener('loadend', function () {
            if (this.status < 200 || this.status >= 300) return
            if (this.responseType === 'json') {
                try { readResponse(this.response) }
                catch (error) { log('could not read media metadata:', error.name) }
            } else if (!this.responseType || this.responseType === 'text') capture(this.responseText)
        }, { once: true })
        return send.apply(this, args)
    }
})()
