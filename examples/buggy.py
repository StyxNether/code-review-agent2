"""Small deliberately buggy example used by the README demo script.

Do not copy these patterns into production code; the review page should flag them.
"""


def average(values):
    total = 0
    for value in values:
        total += value
    return total / len(values)


def find_user(users, name):
    for user in users:
        if user["name"] == name:
            return user
    return users[0]


def load_setting(path):
    try:
        with open(path, encoding="utf-8") as handle:
            return handle.read()
    except:
        return None
