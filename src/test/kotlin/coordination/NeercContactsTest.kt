package coordination

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class NeercContactsTest {
    // UserListItem fields in the order emitted by volunteers-py d7e6b6d.
    private val nativeHeader = "id\tfirst_name_ru\tlast_name_ru\tpatronymic_ru\tfirst_name_en\tlast_name_en" +
        "\titmo_group\temail\tphone\ttelegram_username\tgender\tis_registered\tcancelled"
    private val privateEmail = "synthetic@example.invalid"
    private val shortHeader = "id\tfirst_name_ru\tlast_name_ru\tis_registered\tcancelled"

    @Test
    fun nativeClipboardContainsLiteralQuotesEmptyFieldsAndLowercaseFlags() {
        val tsv = listOf(
            nativeHeader,
            "7\tАнна\tТестовая\tИльинична\tAnna\tTest\tG1\t$privateEmail\t'+0000\tdemo\tfemale\ttrue\tfalse",
            "8\t\t\t\tJean\tO\"Brien\t\t\t\t\t\ttrue\tfalse",
            "9\t\t\t\t\t\t\t\t\t\t\tfalse\tfalse",
            "10\tИван\tТестовый\t\tIvan\tTest\t\t\t\t\t\ttrue\ttrue",
            "11\t\t\t\t\t\t\t\t\t\t\tfalse\ttrue",
        ).joinToString("\n")

        assertEquals(listOf(
            NeercContact(7, "Тестовая Анна Ильинична", true),
            NeercContact(8, "Jean O\"Brien", true),
            NeercContact(9, "", false),
            NeercContact(10, "Тестовый Иван", false),
            NeercContact(11, "", false),
        ), parseNeercContacts(tsv))
    }

    @Test
    fun reorderedColumnsAndAdditionalPrivateDataDoNotAffectIdentity() {
        val header = "\uFEFFemail\tcancelled\tlast_name_en\tid\tis_registered\tfirst_name_en\tnote"
        val data = listOf(
            header,
            "$privateEmail\tfalse\tSame\t21\ttrue\tFirst\t",
            "other@example.invalid\tfalse\tSame\t21\ttrue\tFirst\tupdated",
            "\tfalse\tSame\t2147483647\ttrue\tFirst\t",
        ).joinToString("\r\n", postfix = "\r\n")
        assertEquals(listOf(
            NeercContact(21, "First Same", true),
            NeercContact(2147483647, "First Same", true),
        ), parseNeercContacts(data))
    }

    @Test
    fun conflictingDuplicateNamesOrRegistrationFlagsFailAtTheSecondRow() {
        val first = "1\tИмя\tФамилия\ttrue\ttrue"
        for (different in listOf(
            "1\tДругое\tФамилия\ttrue\ttrue",
            "1\tИмя\tФамилия\tfalse\tfalse",
            "1\tИмя\tФамилия\ttrue\tfalse",
        )) {
            reject("$shortHeader\n$first\n$different", 3)
        }
    }

    @Test
    fun rejectsMissingOrAmbiguousHeadersAndEmptyExports() {
        for (header in listOf(
            "id;first_name_ru;last_name_ru;is_registered;cancelled",
            "id\tfirst_name_ru\tlast_name_ru\tis_registered",
            "id\tis_registered\tcancelled\temail",
            "$shortHeader\tid",
            "",
        )) {
            reject(header, 1)
        }
        reject(shortHeader, 2)
    }

    @Test
    fun rejectsMalformedRowsWithoutEchoingTheInput() {
        val valid = "2\tИмя\tФамилия\ttrue\tfalse"
        for (broken in listOf(
            "0\tSecret\tName\ttrue\tfalse",
            "-42\tSecret\tName\ttrue\tfalse",
            "2147483648\tSecret\tName\ttrue\tfalse",
            "1.5\tSecret\tName\ttrue\tfalse",
            "4\tSecret\tName\t0\tfalse",
            "4\tSecret\tName\tfalse\t",
            "4\tSecret\tName\tfalse\tTRUE",
            "4\t \t \ttrue\tfalse",
            "4\t${"a".repeat(201)}\tName\ttrue\tfalse",
            "4\tSecret\ttrue\tfalse",
            "4\tSecret\tName\ttrue\tfalse\t$privateEmail",
        )) {
            reject("$shortHeader\n$valid\n$broken", 3)
        }
        reject("$shortHeader\n$valid\n\n$valid", 3)
    }

    private fun reject(input: String, line: Int) {
        val error = assertThrows(AppError::class.java) { parseNeercContacts(input) }
        assertEquals(400, error.status)
        val message = error.message.orEmpty()
        assertTrue(message.contains("строка $line", ignoreCase = true), message)
        assertFalse(message.contains(privateEmail))
        assertFalse(message.contains("Secret"))
        assertFalse(message.contains("Другое"))
    }
}
