package ru.cobrowser.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import java.io.IOException
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.concurrent.Executors

/** Какие сайты считаются «российскими» и ходят напрямую, мимо VPN. */
object RuRoutes {
    // Только домены, названия которых опубликованы на официальной странице T2.
    // Это начальный список основных доменов, а не гарантия покрытия всех CDN/поддоменов.
    private val t2Whitelist = listOf(
        "yandex.ru", "vk.com", "ok.ru", "mail.ru", "max.ru",
        "rutube.ru", "kinopoisk.ru", "dzen.ru", "okko.tv", "ivi.ru", "premier.one",
        "gosuslugi.ru", "gov.ru", "nalog.gov.ru", "mos.ru",
        "lenta.ru", "gazeta.ru", "rbc.ru", "rambler.ru", "kommersant.ru",
        "kp.ru", "iz.ru", "aif.ru", "rg.ru", "tass.ru", "ria.ru", "mk.ru",
        "ctc.ru", "1tv.ru", "ntv.ru", "tnt-online.ru", "tv3.ru", "tvcenter.ru",
        "5-tv.ru", "ren.tv", "mir24.tv", "otr-online.ru", "tvzvezda.ru"
    )

    private val builtin = listOf(
        "vk.me", "vk-cdn.net", "vkuseraudio.net", "vkuservideo.net", "userapi.com", "mycdn.me",
        "yandex.com", "yandex.net", "yandex.by", "yandex.kz", "yandex.uz", "yastatic.net", "yandexcloud.net",
        "okko.tv", "ivi.tv", "wink.tv", "premier.one", "kinopoisk.net", "kodik.info", "kodik.biz", "kodik.cc",
        // Video dependencies observed in the CTC player; this does not mean they are on T2's whitelist.
        "api.vigo.ru", "mediavitrina.ru"
    )

    private fun matches(host: String, rules: List<String>): Boolean {
        val h = host.lowercase().trimEnd('.')
        if (h.isEmpty()) return false
        return rules.any { raw ->
            val rule = raw.trim().lowercase().trimStart('.')
            rule.isNotEmpty() && (h == rule || h.endsWith(".$rule"))
        }
    }

    fun isT2Whitelist(host: String): Boolean = matches(host, t2Whitelist)

    fun isDirect(host: String, extra: List<String>): Boolean =
        matches(host, builtin + extra)
}

/**
 * Маленький локальный прокси внутри приложения. WebView и плеер ходят через него,
 * а он для каждого сайта решает: напрямую через Wi-Fi/мобильную сеть (мимо VPN) или обычным путём (через VPN).
 */
class RouteProxy(private val ctx: Context, private val isDirect: (String) -> Boolean) {

    private var server: ServerSocket? = null
    private val pool = Executors.newCachedThreadPool()

    @Volatile
    private var cachedNet: Network? = null

    @Volatile
    private var cachedAt = 0L

    @Volatile
    private var cellularNetwork: Network? = null

    private val cellularMonitor = java.lang.Object()

    @Volatile
    private var cellularCallback: ConnectivityManager.NetworkCallback? = null

    @Volatile private var cellularStatus: String = "Запрос не выполнен"
    @Volatile private var cellularLastError: String = ""

    @Synchronized
    fun start(): Int {
        val s = server
        if (s != null && !s.isClosed) return s.localPort
        val ss = ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"))
        server = ss
        requestCellularNetwork()
        pool.execute {
            try {
                acceptLoop(ss)
            } catch (t: Throwable) {
            }
        }
        return ss.localPort
    }

    @Synchronized
    fun stop() {
        try {
            server?.close()
        } catch (e: Exception) {
        }
        server = null
        try {
            val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            cellularCallback?.let { cm.unregisterNetworkCallback(it) }
        } catch (_: Exception) {
        }
        cellularCallback = null
        cellularNetwork = null
        cachedNet = null
    }

    private fun requestCellularNetwork() {
        try {
            val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            cellularCallback?.let { cm.unregisterNetworkCallback(it) }
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    cellularStatus = "onAvailable: $network"
                    updateCellularCandidate(cm, network)
                }

                override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                    cellularStatus = "onCapabilitiesChanged: $network; CELLULAR=${caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)}; INTERNET=${caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)}; NOT_VPN=${caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)}"
                    updateCellularCandidate(cm, network, caps)
                }

                override fun onUnavailable() {
                    cellularNetwork = null
                    cellularStatus = "onUnavailable: Android не предоставил мобильную сеть"
                    synchronized(cellularMonitor) { cellularMonitor.notifyAll() }
                }

                override fun onLost(network: Network) {
                    if (cellularNetwork == network) cellularNetwork = null
                    if (cachedNet == network) cachedNet = null
                    synchronized(cellularMonitor) { cellularMonitor.notifyAll() }
                }
            }
            cellularCallback = callback
            val request = NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm.requestNetwork(request, callback)
        } catch (e: Exception) {
            cellularLastError = "${e.javaClass.simpleName}: ${e.message}"
            cellularStatus = "requestNetwork exception"
            cellularCallback = null
            cellularNetwork = null
        }
    }

    fun cellularDiagnostics(): String =
        "Статус: $cellularStatus\\nСеть: ${cellularNetwork ?: "не получена"}\\nОшибка: ${cellularLastError.ifBlank { "нет" }}"

    fun probeCellularIp(): String {
        val net = cellularNetwork() ?: return "CELLULAR не получена. $cellularStatus"
        val errors = ArrayList<String>()
        for (endpoint in listOf("https://api.ipify.org", "https://ifconfig.me/ip", "https://icanhazip.com")) {
            try {
                val c = net.openConnection(URL(endpoint))
                c.connectTimeout = 7000
                c.readTimeout = 7000
                val ip = c.getInputStream().bufferedReader().use { it.readText() }.trim()
                if (ip.length in 7..45) return "IP через CELLULAR: $ip\\nСеть: $net"
                errors.add("$endpoint: некорректный ответ")
            } catch (e: Exception) {
                errors.add("$endpoint: ${e.javaClass.simpleName}: ${e.message}")
            }
        }
        return "Сеть получена ($net), IP-проверка не прошла:\\n" + errors.joinToString("\\n")
    }

    private fun updateCellularCandidate(
        cm: ConnectivityManager,
        network: Network,
        supplied: NetworkCapabilities? = null
    ) {
        val caps = supplied ?: cm.getNetworkCapabilities(network) ?: return
        val valid = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
        if (valid) {
            cellularStatus = "Сотовая сеть доступна: $network"
            cellularNetwork = network
            cachedNet = network
            cachedAt = System.currentTimeMillis()
        } else if (cellularNetwork == network) {
            cellularNetwork = null
            cachedNet = null
        }
        synchronized(cellularMonitor) { cellularMonitor.notifyAll() }
    }

    private fun acceptLoop(ss: ServerSocket) {
        while (!ss.isClosed) {
            val c = try {
                ss.accept()
            } catch (e: Exception) {
                break
            }
            pool.execute {
                try {
                    handle(c)
                } catch (t: Throwable) {
                    closeQuiet(c)
                }
            }
        }
    }

    private fun readHead(input: InputStream): String? {
        val buf = ByteArrayOutputStream()
        var state = 0
        while (buf.size() < 16384) {
            val b = input.read()
            if (b < 0) return null
            buf.write(b)
            state = if (b == 13) {
                if (state == 0 || state == 2) state + 1 else 1
            } else if (b == 10) {
                if (state == 1 || state == 3) state + 1 else 0
            } else {
                0
            }
            if (state == 4) return buf.toString("ISO-8859-1")
        }
        return null
    }

    private fun handle(client: Socket) {
        var remote: Socket? = null
        try {
            client.tcpNoDelay = true
            client.soTimeout = 20000
            val cin = client.getInputStream()
            val cout = client.getOutputStream()
            val head = readHead(cin)
            if (head == null) {
                closeQuiet(client)
                return
            }
            client.soTimeout = 0
            val lines = head.split("\r\n")
            val first = lines[0].split(" ")
            if (first.size < 3) {
                closeQuiet(client)
                return
            }
            val method = first[0]
            val target = first[1]
            if (method.equals("CONNECT", ignoreCase = true)) {
                val idx = target.lastIndexOf(':')
                val host = if (idx > 0) target.substring(0, idx) else target
                val port = if (idx > 0) (target.substring(idx + 1).toIntOrNull() ?: 443) else 443
                remote = open(host, port)
                cout.write("HTTP/1.1 200 Connection Established\r\n\r\n".toByteArray())
                cout.flush()
            } else {
                val url = URL(target)
                val host = url.host
                val port = if (url.port == -1) 80 else url.port
                remote = open(host, port)
                val path = if (url.file.isEmpty()) "/" else url.file
                val sb = StringBuilder()
                sb.append(method).append(' ').append(path).append(' ').append(first[2]).append("\r\n")
                for (i in 1 until lines.size) {
                    val l = lines[i]
                    if (l.isEmpty()) continue
                    val low = l.lowercase()
                    if (low.startsWith("proxy-connection:") || low.startsWith("connection:")) continue
                    sb.append(l).append("\r\n")
                }
                sb.append("Connection: close\r\n\r\n")
                val rout = remote.getOutputStream()
                rout.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
                rout.flush()
            }
            val r = remote
            pool.execute {
                try {
                    pipe(r.getInputStream(), cout, client, r)
                } catch (t: Throwable) {
                    closeQuiet(client)
                    closeQuiet(r)
                }
            }
            pipe(cin, r.getOutputStream(), client, r)
        } catch (e: Exception) {
            try {
                client.getOutputStream().write("HTTP/1.1 502 Bad Gateway\r\n\r\n".toByteArray())
            } catch (x: Exception) {
            }
            closeQuiet(client)
            closeQuiet(remote)
        }
    }

    private fun pipe(input: InputStream, output: OutputStream, a: Socket, b: Socket) {
        val buf = ByteArray(16384)
        try {
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                output.write(buf, 0, n)
                output.flush()
            }
        } catch (e: Exception) {
        }
        closeQuiet(a)
        closeQuiet(b)
    }

    private fun closeQuiet(s: Socket?) {
        try {
            s?.close()
        } catch (e: Exception) {
        }
    }

    fun routeDescription(host: String): String = when {
        RuRoutes.isT2Whitelist(host) -> "домен T2-списка; фактический маршрут зависит от системной сети"
        isDirect(host) -> "запрошен прямой маршрут через физическую сеть; фактическое подключение нужно проверять"
        else -> "обычный системный маршрут (может идти через VPN)"
    }

    private fun open(host: String, port: Int): Socket {
        if (RuRoutes.isT2Whitelist(host)) {
            // Белый список T2 работает на обычном маршруте SIM-карты.
            // Не привязываем сокет к Network: это вызывало EPERM и не добавляет домен
            // в список оператора. Для штатной работы T2 просит выключить VPN.
            val s = Socket()
            s.connect(InetSocketAddress(host, port), 12000)
            s.tcpNoDelay = true
            return s
        }
        if (isDirect(host)) {
            // Для остальных ранее настроенных прямых сервисов сохраняем прежний маршрут.
            val net = physicalNetwork()
            if (net != null) {
                try {
                    val addr = net.getByName(host)
                    val s = net.socketFactory.createSocket()
                    s.connect(InetSocketAddress(addr, port), 12000)
                    s.tcpNoDelay = true
                    return s
                } catch (_: Exception) {
                    // Сохраняем прежнее поведение для не-.ru доменов.
                }
            }
        }
        val s = Socket()
        s.connect(InetSocketAddress(host, port), 12000)
        s.tcpNoDelay = true
        return s
    }

    private fun isRuDomain(host: String): Boolean {
        val normalized = host.lowercase().trimEnd('.')
        return normalized == "ru" || normalized.endsWith(".ru")
    }

    // Сохраняем прежний выбор физической сети для других прямых сервисов.
    @Suppress("DEPRECATION")
    private fun physicalNetwork(): Network? {
        val t = System.currentTimeMillis()
        val cached = cachedNet
        if (cached != null && t - cachedAt < 5000) return cached
        var best: Network? = null
        try {
            val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            for (network in cm.allNetworks) {
                val caps = cm.getNetworkCapabilities(network) ?: continue
                if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) continue
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue
                if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)) continue
                if (best == null || caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) best = network
            }
        } catch (_: Exception) {
        }
        cachedNet = best
        cachedAt = t
        return best
    }

    // Возвращает только подтверждённую сотовую сеть. Не использует общий cachedNet:
    // он предназначен для других прямых маршрутов и мог содержать Wi-Fi.
    @Suppress("DEPRECATION")
    private fun cellularNetwork(): Network? {
        cellularNetwork?.let { return it }
        val deadline = System.currentTimeMillis() + 12000L
        while (System.currentTimeMillis() < deadline) {
            try {
                val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
                for (network in cm.allNetworks) {
                    val caps = cm.getNetworkCapabilities(network) ?: continue
                    if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) continue
                    if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) continue
                    if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)) continue
                    cellularNetwork = network
                    return network
                }
            } catch (_: Exception) {
            }
            val remaining = deadline - System.currentTimeMillis()
            if (remaining <= 0L) break
            try {
                synchronized(cellularMonitor) {
                    cellularMonitor.wait(minOf(remaining, 1000L))
                }
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return null
            }
            cellularNetwork?.let { return it }
        }
        return null
    }
}
